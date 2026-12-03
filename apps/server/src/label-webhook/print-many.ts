import { createHash, randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type pg from 'pg';
import { z } from 'zod';
import { requireScope } from '../auth/http.js';
import type { KeptApp } from '../http/app.js';
import { AppError, notFound } from '../http/errors.js';
import type { InventoryDeps } from '../http/routes.js';
import { scopedRead, scopedWrite } from '../http/write.js';
import { shownCodeSql } from '../labels/printed-sql.js';
import { requireCan, requireMembership } from '../locations/access.js';
import type { openLabelWebhook } from './connection.js';
import { MAX_COPIES, MAX_JOB_LABELS } from './limits.js';
import type { LabelTarget } from './payload.js';
import { Query as ContentsQuery, compartmentTargets, targetsOf } from './targets.js';

// Printing several labels to a location's label webhook, one request per label (kept#624).
// An asynchronous print job on Kept's job queue: this file takes the request and says what became
// of every target at once; print-worker.ts sends them one after another.
//
// POST /api/v1/locations/:id/label-webhook/print-many
//   {copies?: 1..99, test?: boolean, and one of
//    targets: [{kind, id}]  (1 to 500, in the order to print), or
//    source: {type: 'contents', root: {kind: 'place'|'container', id}, which?, depth?, self?}
//          | {type: 'compartments', placeId, self?}   (the lists GET .../targets and the
//                                                      furniture's "Print their labels" make)}
//   → 202 {printJobId, total, notSendable: [{kind, id, status, error}]}
// GET /api/v1/locations/:id/label-webhook/print-jobs/:jobId
//   → {id, status, test, total, processed, results: [{kind, id, status, index?, receiverStatus?,
//      error?, shortCode?}], createdAt, finishedAt}
//
// - Every target is checked HERE, as the caller, before the job exists: a thing or place they
//   can't see, one of another location or one in the trash is `failed: not_found`; a thing with
//   no short code yet is `failed: label_code_pending`; in a test a place with no code (a test
//   changes nothing, so it gives none) is `skipped: needs_label_code`. These come back at once and
//   are never sent or numbered. The rest are the job's: `job.index` counts them from 1 and
//   `job.total` is how many, so a receiver collecting the job never waits for one that is not
//   coming. Never more than 500 labels in one job.
// - The job and its Idempotency-Key row are written in one transaction, and the job is queued in
//   it: a retry with the same key answers the same job (`Idempotent-Replayed`) and sends nothing.
// - Nothing is sent from the request: the worker sends one target after another through the
//   same single send (send.ts), at the pace of the location's 300 labels a minute.
// - A place without a short code gets one when its label is sent (never in a test).

/** A job id that is the same for the same seed (an Idempotency-Key and its request), random
 * without one: a UUID in version 4's shape, derived rather than random so a repeat is the same
 * job. Single prints use it; print jobs have their own row id. */
export function jobIdOf(seed: string | null): string {
  if (seed === null) return randomUUID();
  const h = createHash('sha256').update(`label-job|${seed}`).digest();
  h[6] = ((h[6] ?? 0) & 0x0f) | 0x40;
  h[8] = ((h[8] ?? 0) & 0x3f) | 0x80;
  const hex = h.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

type Opened = NonNullable<Awaited<ReturnType<typeof openLabelWebhook>>>;

/** What routes.ts shares with the routes of this file. */
export type PrintContext = {
  openOf: (locationId: string) => Promise<Opened | null>;
  inLocation: {
    module: 'labels';
    moduleLocation: (req: FastifyRequest) => string | null;
  };
  timeoutMs: number | undefined;
};

/** One target of a job, as the row holds it and the job's answer shows it. */
export type StoredTarget = {
  kind: 'thing' | 'place';
  id: string;
  /** The job's `index` (from 1), among the targets that can be sent; none for the others. */
  index: number | null;
  status: 'pending' | 'sending' | 'sent' | 'rejected' | 'failed' | 'skipped';
  receiverStatus?: number;
  error?: string;
  /** The short code the label went out with, once it did. */
  shortCode?: string;
};

const IdParams = z.object({ id: z.uuid() });
const JobParams = z.object({ id: z.uuid(), jobId: z.uuid() });
const Target = z.strictObject({ kind: z.enum(['thing', 'place']), id: z.uuid() });

const Source = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('contents'),
    root: z.strictObject({ kind: z.enum(['place', 'container']), id: z.uuid() }),
    which: z.enum(['unprinted', 'all']).optional(),
    depth: z.enum(['direct', 'all']).optional(),
    self: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('compartments'),
    placeId: z.uuid(),
    self: z.boolean().optional(),
  }),
]);

const PrintManyBody = z
  .strictObject({
    targets: z.array(Target).min(1).max(MAX_JOB_LABELS).optional(),
    source: Source.optional(),
    copies: z.number().int().min(1).max(MAX_COPIES).optional(),
    test: z.boolean().optional(),
  })
  .superRefine((body, ctx) => {
    if ((body.targets === undefined) === (body.source === undefined)) {
      ctx.addIssue({ code: 'custom', message: 'Name the targets or a source, one of them.' });
    }
    const seen = new Set<string>();
    for (const [i, t] of (body.targets ?? []).entries()) {
      const key = `${t.kind}:${t.id.toLowerCase()}`;
      if (seen.has(key)) {
        ctx.addIssue({
          code: 'custom',
          path: ['targets', i],
          message: 'A target is listed twice.',
        });
      }
      seen.add(key);
    }
  });
type PrintManyBody = z.infer<typeof PrintManyBody>;

const Result = z.object({
  kind: z.enum(['thing', 'place']),
  id: z.string(),
  /** sent: the receiver took it. rejected: it answered with an HTTP error (`receiverStatus`).
   * failed: not sent (`error` says why). skipped: not sent, and not tried. pending/sending: the
   * job has not got to it. */
  status: z.enum(['pending', 'sending', 'sent', 'rejected', 'failed', 'skipped']),
  index: z.number().int().nullable(),
  receiverStatus: z.number().int().optional(),
  error: z.string().optional(),
  shortCode: z.string().optional(),
});

const Created = z.object({
  printJobId: z.string(),
  total: z.number().int(),
  notSendable: z.array(Result),
});

const View = z.object({
  id: z.string(),
  status: z.enum(['queued', 'running', 'done', 'failed']),
  test: z.boolean(),
  copies: z.number().int(),
  /** The labels this job sends (its `job.total`). */
  total: z.number().int(),
  /** How many of them have been dealt with. */
  processed: z.number().int(),
  results: z.array(Result),
  error: z.string().nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  finishedAt: z.iso.datetime({ offset: true }).nullable(),
});

/** How a job's targets stand: how many of those it sends are done with. */
export const processedOf = (targets: readonly StoredTarget[]): number =>
  targets.filter((t) => t.index !== null && t.status !== 'pending' && t.status !== 'sending')
    .length;

type Ref = { kind: 'thing' | 'place'; id: string };

/** The targets a request names, in the order to print: its list, or the server's listing. */
async function refsOf(
  client: pg.ClientBase,
  locationId: string,
  body: PrintManyBody,
): Promise<Ref[]> {
  if (body.targets) return body.targets.map((t) => ({ kind: t.kind, id: t.id.toLowerCase() }));
  const source = body.source as NonNullable<PrintManyBody['source']>;
  if (source.type === 'compartments') {
    const list = await compartmentTargets(
      client,
      locationId,
      source.placeId.toLowerCase(),
      source.self === true,
    );
    return list.map((n) => ({ kind: n.kind, id: n.id }));
  }
  const q = ContentsQuery.parse({
    [source.root.kind]: source.root.id,
    which: source.which,
    depth: source.depth,
    self: source.self ? '1' : '0',
  });
  const listing = await targetsOf(client, locationId, q);
  if (listing.more > 0) {
    throw new AppError(
      'validation',
      400,
      `A print job takes at most ${MAX_JOB_LABELS} labels; this one has ${
        listing.targets.length + listing.more
      }.`,
    );
  }
  return listing.targets.map((t) => ({ kind: t.kind, id: t.id }));
}

/**
 * What becomes of each target, read as the caller. Sendable ones are numbered from 1 over
 * themselves only, after the others are out, so the numbers have no gaps.
 */
export async function planTargets(
  client: pg.ClientBase,
  locationId: string,
  refs: readonly Ref[],
  test: boolean,
): Promise<{ targets: StoredTarget[]; total: number }> {
  const targets: StoredTarget[] = [];
  let index = 0;
  for (const ref of refs) {
    const table = ref.kind === 'place' ? 'places' : 'things';
    const col = ref.kind === 'place' ? 'place_id' : 'thing_id';
    const { rows } = await client.query<{ location_id: string; code: string | null }>(
      `SELECT x.location_id, ${shownCodeSql(col, 'x.id')} AS code
         FROM public.${table} x
        WHERE x.id = $1 AND x.deleted_at IS NULL
          ${ref.kind === 'place' ? 'AND NOT x.is_unplaced' : ''}`,
      [ref.id],
    );
    const row = rows[0];
    if (!row || row.location_id !== locationId) {
      targets.push({ ...ref, index: null, status: 'failed', error: 'not_found' });
    } else if (row.code === null && ref.kind === 'thing') {
      targets.push({ ...ref, index: null, status: 'failed', error: 'label_code_pending' });
    } else if (row.code === null && test) {
      // A test changes nothing, so it can't give the place the code its label needs.
      targets.push({ ...ref, index: null, status: 'skipped', error: 'needs_label_code' });
    } else {
      index += 1;
      targets.push({ ...ref, index, status: 'pending' });
    }
  }
  return { targets, total: index };
}

type JobRow = {
  id: string;
  status: 'queued' | 'running' | 'done' | 'failed';
  test: boolean;
  copies: number;
  total: number;
  targets: StoredTarget[];
  error: string | null;
  created_at: Date;
  finished_at: Date | null;
};

export function printManyRoutes(app: KeptApp, deps: InventoryDeps, ctx: PrintContext): void {
  const { pools } = deps;

  app.post(
    '/api/v1/locations/:id/label-webhook/print-many',
    {
      config: ctx.inLocation,
      schema: { params: IdParams, body: PrintManyBody, response: { 202: Created } },
    },
    async (req, reply) => {
      const locationId = req.params.id.toLowerCase();
      const { copies = 1, test = false } = req.body;
      return scopedWrite(pools, req, reply, async (_tx, client, scope) => {
        const { role } = await requireMembership(client, locationId);
        requireCan(role, 'labels.use');
        const { rows: cfg } = await client.query<{ configured: boolean }>(
          'SELECT kept.label_webhook_configured($1) AS configured',
          [locationId],
        );
        if (cfg[0]?.configured !== true) throw notFound();
        // The webhook must be one that can be sent to: a job queued for one that cannot is no
        // help to anyone (the worker would only fail it).
        if (!(await ctx.openOf(locationId))) throw notFound();

        const refs = await refsOf(client, locationId, req.body);
        if (refs.length === 0) {
          throw new AppError('validation', 400, 'There is nothing to print.');
        }
        const plan = await planTargets(client, locationId, refs, test);
        const { rows } = await client.query<{ id: string }>(
          `INSERT INTO public.label_print_jobs
             (location_id, created_by, token_id, mfa, test, copies, status, total, targets)
           VALUES ($1, kept.current_user_id(), $2, $3, $4, $5, $6, $7, $8::jsonb)
           RETURNING id`,
          [
            locationId,
            scope.tokenId ?? null,
            scope.mfa,
            test,
            copies,
            plan.total === 0 ? 'done' : 'queued',
            plan.total,
            JSON.stringify(plan.targets),
          ],
        );
        const printJobId = (rows[0] as { id: string }).id;
        // In this transaction: the job exists if and only if the request and its key commit.
        if (plan.total > 0) {
          if (!deps.jobs)
            throw new AppError('internal', 503, 'Jobs are not running on this server.');
          await deps.jobs.send(client, 'label-print', { printJobId });
        }
        return {
          status: 202,
          body: {
            printJobId,
            total: plan.total,
            notSendable: plan.targets
              .filter((t) => t.index === null)
              .map((t) => ({ ...t, index: null })),
          },
        };
      });
    },
  );

  app.get(
    '/api/v1/locations/:id/label-webhook/print-jobs/:jobId',
    {
      config: ctx.inLocation,
      schema: { params: JobParams, response: { 200: View } },
    },
    async (req) => {
      const locationId = req.params.id.toLowerCase();
      requireScope(req);
      return scopedRead(pools, req, async (_tx, client) => {
        const { role } = await requireMembership(client, locationId);
        requireCan(role, 'labels.use');
        const { rows } = await client.query<JobRow>(
          `SELECT id, status, test, copies, total, targets, error, created_at, finished_at
             FROM public.label_print_jobs WHERE id = $1 AND location_id = $2`,
          [req.params.jobId.toLowerCase(), locationId],
        );
        const job = rows[0];
        if (!job) throw notFound();
        return {
          id: job.id,
          status: job.status,
          test: job.test,
          copies: job.copies,
          total: job.total,
          processed: processedOf(job.targets),
          results: job.targets,
          error: job.error,
          createdAt: job.created_at.toISOString(),
          finishedAt: job.finished_at?.toISOString() ?? null,
        };
      });
    },
  );
}

export type { LabelTarget };
