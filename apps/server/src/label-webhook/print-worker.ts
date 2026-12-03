import { allowPrivateAddresses } from '../ai/runtime.js';
import { actorOf } from '../audit/actor.js';
import { audited } from '../audit/audited.js';
import { limiterKey, reserveInWindow } from '../auth/sign-in-limiter.js';
import type { SecretKeys } from '../crypto/keyring.js';
import type { Pools } from '../db/pools.js';
import { type Scope, withScope, withSystem } from '../db/scope.js';
import { AppError } from '../http/errors.js';
import { defineJob, type JobDefinition } from '../jobs/boss.js';
import { JOB_POLICIES } from '../jobs/policies.js';
import type { SystemJobDeps } from '../jobs/system.js';
import { labelPlace } from '../places/service.js';
import { LabelWebhookTargetMismatch, LabelWebhookUnreadable } from './config.js';
import { openLabelWebhook } from './connection.js';
import { PRINTS_PER_MINUTE } from './limits.js';
import { LabelCodePendingError, labelPayload } from './payload.js';
import type { StoredTarget } from './print-many.js';
import { sendLabel } from './send.js';

// The `label-print` job (kept#624): works off one print job (print-many.ts) a target after
// another, as kept_system with the creator's scope re-assumed for everything done in their name.
// `data` is `{printJobId}` and nothing else (jobs/boss.ts): who, where, what and how many come
// from the job's row; the address and secret from the location's sealed webhook.
//
// For each target not yet recorded, in order:
//   1. wait for the location's minute (PRINTS_PER_MINUTE labels, the same count the single print
//      uses): when it is used up the worker waits for the next one, it never gives up or sends
//      less than it was asked;
//   2. mark the target `sending` (so a restart knows it may have gone out);
//   3. as the creator: a place with no short code is given one (never in a test), and the label's
//      data is read (RLS decides what exists);
//   4. send it through sendLabel(): the one send path, `Kept-Delivery` derived from the job and
//      the target, `job.id` the print job's id, `job.index` and `job.total` as numbered when the
//      job was made;
//   5. in ONE transaction as the creator: mark it printed (not in a test), audit it, and record
//      its outcome in the job row.
// A connection-level failure (no connection, a timeout, a private address, a redirect) stops the
// job: the targets not yet tried are `skipped`, because they would meet the same.
//
// A restart (pg-boss runs the job again after a crash or when its attempt expires) carries on at
// the first target not recorded. One that was `sending` is sent again with the very same
// `Kept-Delivery`: a receiver that drops a delivery it has taken prints it once. So a crash can
// repeat a delivery, never lose a target, and never leave a gap in the numbering.

export type LabelPrintOptions = {
  /** Labels a location may send a minute. */
  printsPerMinute?: number;
  /** Per request, as the single print. */
  timeoutMs?: number;
  /** How the worker waits for the next minute; tests move the clock instead of waiting. */
  sleep?: (ms: number) => Promise<void>;
  /** Tests: runs after a target has been sent and before its outcome is recorded (a crash
   * there is the case the repeat of a delivery exists for). */
  afterSend?: (position: number) => void | Promise<void>;
};

export type LabelPrintDeps = {
  pools: Pick<Pools, 'system' | 'auth'> & Partial<Pick<Pools, 'app'>>;
  secretKeys: (() => SecretKeys) | null;
  publicUrl: string;
  log: { info: (obj: object, msg: string) => void; error: (obj: object, msg: string) => void };
  options?: LabelPrintOptions;
};

type JobRow = {
  id: string;
  location_id: string;
  created_by: string;
  token_id: string | null;
  mfa: boolean;
  test: boolean;
  copies: number;
  status: string;
  total: number;
  targets: StoredTarget[];
};

/** A delivery that reached no one: the rest would meet the same. */
const TRANSPORT = new Set(['timeout', 'network', 'private_address', 'redirect_refused']);

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Records one target's entry in the job row (the caller's transaction or kept_system's). */
async function recordTarget(
  client: { query: (text: string, values: unknown[]) => Promise<unknown> },
  jobId: string,
  position: number,
  entry: StoredTarget,
): Promise<void> {
  await client.query(
    `UPDATE public.label_print_jobs
        SET targets = jsonb_set(targets, ARRAY[$2::text], $3::jsonb), updated_at = now()
      WHERE id = $1`,
    [jobId, String(position), JSON.stringify(entry)],
  );
}

const scopeOf = (job: JobRow): Scope => ({
  userId: job.created_by,
  mfa: job.mfa,
  ...(job.token_id ? { tokenId: job.token_id } : {}),
});

async function load(deps: LabelPrintDeps, id: string): Promise<JobRow | null> {
  return withSystem(deps.pools.system, async (_tx, c) => {
    const { rows } = await c.query<JobRow>(
      `SELECT id, location_id, created_by, token_id, mfa, test, copies, status, total, targets
         FROM public.label_print_jobs WHERE id = $1`,
      [id],
    );
    return rows[0] ?? null;
  });
}

/** Ends a job: the targets not yet dealt with get `reason`, the job its status. */
async function settle(
  deps: LabelPrintDeps,
  jobId: string,
  status: 'done' | 'failed',
  rest: { status: StoredTarget['status']; error?: string } | null,
  error: string | null,
): Promise<void> {
  await withSystem(deps.pools.system, async (_tx, c) => {
    const { rows } = await c.query<{ targets: StoredTarget[] }>(
      'SELECT targets FROM public.label_print_jobs WHERE id = $1 FOR UPDATE',
      [jobId],
    );
    const targets = (rows[0]?.targets ?? []).map((t) =>
      rest && (t.status === 'pending' || t.status === 'sending')
        ? { ...t, status: rest.status, ...(rest.error ? { error: rest.error } : {}) }
        : t,
    );
    await c.query(
      `UPDATE public.label_print_jobs
          SET status = $2, targets = $3::jsonb, error = $4, finished_at = now(), updated_at = now()
        WHERE id = $1`,
      [jobId, status, JSON.stringify(targets), error],
    );
  });
}

export async function runLabelPrintJob(deps: LabelPrintDeps, printJobId: string): Promise<void> {
  const opts = deps.options ?? {};
  const perMinute = opts.printsPerMinute ?? PRINTS_PER_MINUTE;
  const sleep = opts.sleep ?? wait;
  const appPool = deps.pools.app;
  if (!appPool) throw new Error('the label-print job needs the app pool');
  const job = await load(deps, printJobId);
  if (!job || job.status === 'done' || job.status === 'failed') return;
  const scope = scopeOf(job);

  await withSystem(deps.pools.system, (_tx, c) =>
    c.query(
      `UPDATE public.label_print_jobs
          SET status = 'running', started_at = coalesce(started_at, now()), updated_at = now()
        WHERE id = $1`,
      [printJobId],
    ),
  );

  // The sealed target, once (what the location has now, not what it had when the job was made).
  let opened: Awaited<ReturnType<typeof openLabelWebhook>> = null;
  try {
    if (!deps.secretKeys) throw new AppError('internal', 503, 'no secret keys');
    opened = await openLabelWebhook(deps.pools.system, deps.secretKeys, job.location_id);
  } catch (e) {
    // A webhook that no longer opens, or no keys on this server: the job cannot be sent.
    const unusable =
      e instanceof LabelWebhookTargetMismatch ||
      e instanceof LabelWebhookUnreadable ||
      e instanceof AppError;
    if (!unusable) throw e;
    opened = null;
  }
  if (!opened) {
    await settle(
      deps,
      printJobId,
      'failed',
      { status: 'skipped', error: 'webhook_unusable' },
      'webhook_unusable',
    );
    return;
  }
  const allowPrivate = await allowPrivateAddresses(deps.pools);

  const total = job.total;
  for (const [position, target] of job.targets.entries()) {
    if (target.status !== 'pending' && target.status !== 'sending') continue;
    const index = target.index as number;

    // 1. The minute's allowance, waited for.
    for (;;) {
      const decision = await reserveInWindow(
        deps.pools.auth,
        limiterKey('label-webhook-print', job.location_id),
        perMinute,
        60,
      );
      if (decision.allowed) break;
      await sleep(decision.retryAfter * 1000);
    }

    // 2. It may have gone out from here on.
    await withSystem(deps.pools.system, (_tx, c) =>
      recordTarget(c, printJobId, position, { ...target, status: 'sending' }),
    );

    // 3. As the creator: its code, its data.
    const read = await withScope(appPool, scope, async (tx, client) => {
      try {
        if (target.kind === 'place' && !job.test) {
          const ctx = { tx, client, scope, requestId: printJobId, jobs: null, files: null };
          await labelPlace(ctx, target.id);
        }
        const { rows } = await client.query<{ location_id: string }>(
          `SELECT location_id FROM public.${target.kind === 'place' ? 'places' : 'things'}
            WHERE id = $1 AND deleted_at IS NULL`,
          [target.id],
        );
        if (rows[0]?.location_id !== job.location_id) return { error: 'not_found' as const };
        return {
          payload: await labelPayload(client, {
            target: { kind: target.kind, id: target.id },
            copies: job.copies,
            job: { id: printJobId, index, total },
            test: job.test,
            publicUrl: deps.publicUrl,
            params: (opened as NonNullable<typeof opened>).config.params,
            now: new Date(),
          }),
        };
      } catch (e) {
        if (e instanceof LabelCodePendingError) return { error: 'label_code_pending' as const };
        if (e instanceof AppError && (e.status === 404 || e.status === 403)) {
          return { error: 'not_found' as const };
        }
        throw e;
      }
    });
    if ('error' in read) {
      await withScope(appPool, scope, (_tx, client) =>
        recordTarget(client, printJobId, position, {
          ...target,
          status: 'failed',
          error: read.error,
        }),
      );
      continue;
    }

    // 4. The one send path.
    const sent = await sendLabel({
      url: opened.url,
      headerName: opened.headerName,
      config: opened.config,
      payload: read.payload,
      allowPrivate,
      deliveryKey: `${printJobId}|${target.kind}|${target.id}`,
      test: job.test,
      ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    });
    await opts.afterSend?.(position);

    // 5. Printed, audited and recorded, together.
    const entry: StoredTarget = sent.ok
      ? {
          ...target,
          status: 'sent',
          receiverStatus: sent.status,
          shortCode: read.payload.short_code,
        }
      : sent.status !== undefined
        ? { ...target, status: 'rejected', receiverStatus: sent.status, error: sent.error }
        : { ...target, status: 'failed', error: sent.error };
    await withScope(appPool, scope, async (tx, client) => {
      if (sent.ok && !job.test) {
        await client.query(
          `UPDATE public.short_ids SET printed_at = coalesce(printed_at, now())
            WHERE code = $1 AND location_id = $2 AND state = 'assigned'`,
          [read.payload.short_code, job.location_id],
        );
      }
      await audited(tx, {
        locationId: job.location_id,
        actor: actorOf(scope),
        action: 'label_webhook.print',
        entity: { type: 'label_webhook', id: (opened as NonNullable<typeof opened>).id },
        after: {
          kind: target.kind,
          id: target.id,
          copies: job.copies,
          status: sent.ok ? 'sent' : sent.error,
          ...(job.test ? { test: true } : {}),
        },
        requestId: printJobId,
      });
      await recordTarget(client, printJobId, position, entry);
    });
    if (!sent.ok && sent.status === undefined && TRANSPORT.has(sent.error)) {
      await settle(deps, printJobId, 'done', { status: 'skipped' }, null);
      return;
    }
  }
  await settle(deps, printJobId, 'done', null, null);
}

export function labelPrintJobs(deps: SystemJobDeps): JobDefinition[] {
  return [
    defineJob({
      name: 'label-print',
      kind: 'system',
      policy: JOB_POLICIES['label-print'],
      handler: async (data) => {
        const id = (data as { printJobId?: unknown } | null)?.printJobId;
        if (typeof id !== 'string') throw new Error('label-print: no job named');
        const keys = deps.secretKeys;
        await runLabelPrintJob(
          {
            pools: deps.pools,
            secretKeys: keys ? () => keys : null,
            publicUrl: deps.publicUrl,
            log: deps.log,
            ...(deps.labelPrint ? { options: deps.labelPrint } : {}),
          },
          id,
        );
      },
    }),
  ];
}
