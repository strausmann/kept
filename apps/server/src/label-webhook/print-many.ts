import { createHash, randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import { z } from 'zod';
import { allowPrivateAddresses } from '../ai/runtime.js';
import { actorOf } from '../audit/actor.js';
import { audited } from '../audit/audited.js';
import { rateLimited, requireScope } from '../auth/http.js';
import { limiterKey, reserveManyInWindow } from '../auth/sign-in-limiter.js';
import { withScope } from '../db/scope.js';
import type { KeptApp } from '../http/app.js';
import { hashRequest, storedResponse, withIdempotency } from '../http/conventions.js';
import { AppError, notFound } from '../http/errors.js';
import type { InventoryDeps } from '../http/routes.js';
import { IDEMPOTENCY_HEADER, REPLAYED_HEADER, scopedRead } from '../http/write.js';
import { requireCan, requireMembership } from '../locations/access.js';
import { labelPlace } from '../places/service.js';
import type { openLabelWebhook } from './connection.js';
import { MAX_COPIES, MAX_JOB_LABELS, MAX_TARGETS, PRINTS_PER_MINUTE } from './limits.js';
import {
  LabelCodePendingError,
  type LabelPayload,
  type LabelTarget,
  labelPayload,
} from './payload.js';
import { sendLabel } from './send.js';

// Printing several labels to a location's label webhook (kept#624, "one request per thing").
//
// POST /api/v1/locations/:id/label-webhook/print-many
//   {targets: [{kind, id}] (1 to 100), copies?: 1..99, test?: boolean,
//    job?: {id, offset, total}}
//   → {job: {id, total}, results: [{kind, id, status, receiverStatus?, error?}], auditRecorded?}
//
// - One request to the receiver per target, one after the other, each exactly what a single print
//   of that target sends (the same sealed target, sender and payload), plus its `job`: the same id
//   for the whole call, `index` from 1 and `total` the labels of the job. The first request of a
//   call with no `job` of its own starts one (an id derived from the Idempotency-Key, so a repeat
//   keeps it); a person's print of more than 100 labels sends the same `job.id` in every call
//   with the `offset` it has reached and the `total` of the whole job.
// - A place with no short code yet is given one first (as the batch builder does when it prints
//   places), audited as `place.label`; a thing with none is `label_code_pending`.
// - Each target is read and checked as the caller, as a single print does: a thing they can't see,
//   one in another location, one with no short code yet is `failed` (never sent), whatever the
//   others do. Nothing is sent before every target has been read.
// - A receiver that answers with an HTTP error for one target is `rejected` and the rest go on. A
//   target that can't be sent at all (the receiver can't be reached, times out, the address is
//   private, it redirects) is `failed`, and every target after it is `skipped`: the same cause
//   would fail all of them, and a long wait on each would hold the request.
// - Every target sent counts as one label against the location's minute (PRINTS_PER_MINUTE); a
//   call that doesn't fit the rest of the minute is refused whole, 429, before anything is sent.
// - The Idempotency-Key covers the whole call; a repeat is answered from the stored result and
//   sends nothing. Kept-Delivery is derived per target from the key, so a send repeated after a
//   failed audit carries the ids it had.
// - Afterwards, in one transaction of its own: each target the receiver took is marked printed
//   (never for a test send), each one attempted is audited as `label_webhook.print`. A test send
//   (`test: true`) marks nothing and says so in the audit.

/** A job id that is the same for the same seed (an Idempotency-Key and its request), random
 * without one. A UUID, so receivers can use it as one. */
export function jobIdOf(seed: string | null): string {
  if (seed === null) return randomUUID();
  const h = createHash('sha256').update(`label-job|${seed}`).digest();
  h[6] = ((h[6] ?? 0) & 0x0f) | 0x40; // version 4's shape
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

const IdParams = z.object({ id: z.uuid() });
const Target = z.strictObject({ kind: z.enum(['thing', 'place']), id: z.uuid() });

const PrintManyBody = z
  .strictObject({
    targets: z.array(Target).min(1).max(MAX_TARGETS),
    copies: z.number().int().min(1).max(MAX_COPIES).optional(),
    test: z.boolean().optional(),
    job: z
      .strictObject({
        id: z.uuid(),
        offset: z.number().int().min(0),
        total: z.number().int().min(1).max(MAX_JOB_LABELS),
      })
      .optional(),
  })
  .superRefine((body, ctx) => {
    const seen = new Set<string>();
    for (const [i, t] of body.targets.entries()) {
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
    if (body.job && body.job.offset + body.targets.length > body.job.total) {
      ctx.addIssue({
        code: 'custom',
        path: ['job'],
        message: 'The job is smaller than the targets it is said to start at its offset.',
      });
    }
  });

const Result = z.object({
  kind: z.enum(['thing', 'place']),
  id: z.string(),
  /** sent: the receiver took it. rejected: it answered with an HTTP error (`receiverStatus`).
   * failed: not sent (`error` says why). skipped: not tried, an earlier one could not be sent. */
  status: z.enum(['sent', 'rejected', 'failed', 'skipped']),
  receiverStatus: z.number().int().optional(),
  error: z.string().optional(),
});
type Result = z.infer<typeof Result>;

const Answer = z.object({
  job: z.object({ id: z.string(), total: z.number().int() }),
  results: z.array(Result),
  auditRecorded: z.literal(false).optional(),
});
type Answer = z.infer<typeof Answer>;

type Read = { target: LabelTarget; payload: LabelPayload } | { target: LabelTarget; error: string };

export function printManyRoutes(app: KeptApp, deps: InventoryDeps, ctx: PrintContext): void {
  const { pools } = deps;

  app.post(
    '/api/v1/locations/:id/label-webhook/print-many',
    {
      config: ctx.inLocation,
      schema: { params: IdParams, body: PrintManyBody, response: { 200: Answer } },
    },
    async (req, reply) => {
      const locationId = req.params.id.toLowerCase();
      const scope = requireScope(req);
      const { targets, job } = req.body;
      const copies = req.body.copies ?? 1;
      const test = req.body.test === true;

      const keyHeader = req.headers[IDEMPOTENCY_HEADER];
      const key = (Array.isArray(keyHeader) ? keyHeader[0] : keyHeader)?.trim() || undefined;
      const requestHash = hashRequest(req.method, req.url, req.body);
      const seed = key ? `${scope.userId}|${key}|${requestHash}` : null;
      const jobId = job?.id ?? jobIdOf(seed);

      // 1. As the caller: may they print here, is a webhook set up, and did this very request
      //    already go out? Then its answer is replayed.
      const replay = await scopedRead(pools, req, async (tx, client) => {
        const { role } = await requireMembership(client, locationId);
        requireCan(role, 'labels.use');
        const stored = key ? await storedResponse(tx, scope.userId, key, requestHash) : null;
        if (stored) return stored;
        const { rows } = await client.query<{ configured: boolean }>(
          'SELECT kept.label_webhook_configured($1) AS configured',
          [locationId],
        );
        if (rows[0]?.configured !== true) throw notFound();
        return null;
      });
      if (replay) {
        reply.header(REPLAYED_HEADER, 'true');
        reply.code(replay.status as 200);
        return replay.body as Answer;
      }
      // 2. The sealed target and parameters.
      const opened = await ctx.openOf(locationId);
      if (!opened) throw notFound();

      // 3a. A place has a short code only once someone asked for one (the batch builder makes it as
      //     it prints): a place in the list that has none gets its code now, as the caller, audited
      //     like "Give it a label ID". A thing's code is made with the thing: with none, it is
      //     `label_code_pending` below.
      if (targets.some((x) => x.kind === 'place')) {
        await withScope(pools.app, scope, async (tx, client) => {
          const c = { tx, client, scope, requestId: req.id, jobs: null, files: null };
          for (const target of targets) {
            if (target.kind !== 'place') continue;
            const id = target.id.toLowerCase();
            const { rows } = await client.query<{ location_id: string; coded: boolean }>(
              `SELECT pl.location_id,
                      EXISTS (SELECT 1 FROM public.short_ids s
                               WHERE s.place_id = pl.id AND s.is_primary AND s.state = 'assigned')
                        AS coded
                 FROM public.places pl
                WHERE pl.id = $1 AND pl.deleted_at IS NULL AND NOT pl.is_unplaced`,
              [id],
            );
            if (rows[0]?.location_id === locationId && !rows[0].coded) await labelPlace(c, id);
          }
        });
      }

      // 3b. Every target's data, read as the caller. A target that can't be read is `failed`,
      //    and the others are not held up by it. The job's `index` is among the labels that go
      //    out, so a receiver collecting the job is never waiting for one that was never sent.
      const now = new Date();
      const read = await scopedRead(pools, req, async (_tx, client): Promise<Read[]> => {
        const out: Read[] = [];
        for (const target of targets) {
          const id = target.id.toLowerCase();
          const { rows } = await client.query<{ location_id: string }>(
            `SELECT location_id FROM public.${target.kind === 'place' ? 'places' : 'things'}
              WHERE id = $1 AND deleted_at IS NULL`,
            [id],
          );
          if (rows[0]?.location_id !== locationId) {
            out.push({ target, error: 'not_found' });
            continue;
          }
          try {
            const payload = await labelPayload(client, {
              target: { kind: target.kind, id },
              copies,
              // Placeholder: the real index and total are set once it is known what goes out.
              job: { id: jobId, index: 1, total: 1 },
              test,
              publicUrl: deps.env.KEPT_PUBLIC_URL,
              params: opened.config.params,
              now,
            });
            if (payload.location.id !== locationId) out.push({ target, error: 'not_found' });
            else out.push({ target, payload });
          } catch (e) {
            if (e instanceof LabelCodePendingError) {
              out.push({ target, error: 'label_code_pending' });
            } else if (e instanceof AppError && e.status === 404) {
              out.push({ target, error: 'not_found' });
            } else throw e;
          }
        }
        return out;
      });
      const sendable = read.filter((r) => 'payload' in r).length;
      const total = job?.total ?? sendable;
      const offset = job?.offset ?? 0;

      // 4. The minute's allowance, all of it at once: never a call sent halfway for want of room.
      if (sendable > 0) {
        const decision = await reserveManyInWindow(
          pools.auth,
          limiterKey('label-webhook-print', locationId),
          PRINTS_PER_MINUTE,
          60,
          sendable,
        );
        if (!decision.allowed) throw rateLimited(reply, decision.retryAfter);
      }

      // 5. The sends, one at a time, with no database transaction of ours open.
      const allowPrivate = await allowPrivateAddresses(pools);
      const results: Result[] = [];
      /** The targets the receiver was asked about (sent or not), for the audit. */
      const attempted: { target: LabelTarget; status: string }[] = [];
      let stopped = false;
      let index = offset;
      for (const item of read) {
        const { target } = item;
        if ('error' in item) {
          results.push({ kind: target.kind, id: target.id, status: 'failed', error: item.error });
          continue;
        }
        index += 1;
        if (stopped) {
          results.push({ kind: target.kind, id: target.id, status: 'skipped' });
          continue;
        }
        const sent = await sendLabel({
          url: opened.url,
          headerName: opened.headerName,
          config: opened.config,
          payload: { ...item.payload, job: { id: jobId, index, total } },
          allowPrivate,
          // The same key and request is the same delivery of this target: the receiver can drop a
          // repeat of one it already took.
          ...(seed ? { deliveryKey: `${seed}|${target.kind}|${target.id.toLowerCase()}` } : {}),
          test,
          ...(ctx.timeoutMs ? { timeoutMs: ctx.timeoutMs } : {}),
        });
        if (sent.ok) {
          results.push({
            kind: target.kind,
            id: target.id,
            status: 'sent',
            receiverStatus: sent.status,
          });
          attempted.push({ target, status: 'sent' });
        } else if (sent.status !== undefined) {
          results.push({
            kind: target.kind,
            id: target.id,
            status: 'rejected',
            receiverStatus: sent.status,
            error: sent.error,
          });
          attempted.push({ target, status: sent.error });
        } else {
          results.push({ kind: target.kind, id: target.id, status: 'failed', error: sent.error });
          attempted.push({ target, status: sent.error });
          stopped = true;
        }
      }

      // 6. The marks and the audit, afterwards, in ONE transaction of their own, for what the
      //    receiver refused as much as for what it took; with the key's row, so that once this
      //    commits a repeat is answered from it.
      const answer = { status: 200, body: { job: { id: jobId, total }, results } };
      if (attempted.length === 0 && !key) return answer.body;
      let auditRecorded = true;
      try {
        const written = await withScope(pools.app, scope, async (tx, client) => {
          const record = async () => {
            for (const a of attempted) {
              const payload = read.find((r) => r.target === a.target && 'payload' in r) as Extract<
                Read,
                { payload: LabelPayload }
              >;
              if (a.status === 'sent' && !test) {
                await client.query(
                  `UPDATE public.short_ids SET printed_at = coalesce(printed_at, now())
                    WHERE code = $1 AND location_id = $2 AND state = 'assigned'`,
                  [payload.payload.short_code, locationId],
                );
              }
              await audited(tx, {
                locationId,
                actor: actorOf(scope),
                action: 'label_webhook.print',
                entity: { type: 'label_webhook', id: opened.id },
                after: {
                  kind: a.target.kind,
                  id: a.target.id,
                  copies,
                  status: a.status,
                  ...(test ? { test: true } : {}),
                },
                requestId: req.id,
              });
            }
            return answer;
          };
          return key ? withIdempotency(tx, scope.userId, key, requestHash, record) : record();
        });
        // A concurrent twin committed its answer first: this one is its replay.
        if ('replayed' in written && written.replayed) {
          reply.header(REPLAYED_HEADER, 'true');
          reply.code(written.status as 200);
          return written.body as Answer;
        }
      } catch (err) {
        if (err instanceof AppError) throw err;
        // The labels have gone out and cannot be taken back: say so rather than 500, and keep the
        // reason in the log (never the secret). Nothing is stored for the key, so a repeat sends
        // again, with the same Kept-Delivery per target.
        auditRecorded = false;
        req.log.error({ err }, 'label webhook audit failed after the sends');
      }
      return { ...answer.body, ...(auditRecorded ? {} : { auditRecorded: false as const }) };
    },
  );
}
