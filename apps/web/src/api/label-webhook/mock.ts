/**
 * Mock handlers for a location's label webhook (kept#624), answering as
 * `apps/server/src/label-webhook/routes.ts` does: the configuration to owners and admins (the
 * secret is never answered; `hasSecret` says whether one is saved), the status to every member,
 * a sample send, and the print.
 *
 * Test hooks: `failLabelWebhook(state, 'http_500' | 'timeout' | …)` makes the receiver fail from
 * now on (`null` ends it); `failLabelTargets(state, ids, 'http_500')` makes it refuse only those
 * targets of a print of several; a URL with `private.example` in it is refused as a private address.
 * A print repeated with the same Idempotency-Key is answered from the first answer.
 *
 * Where it is simpler than the server (a test must not rely on these): the key is scoped by
 * location, the server scopes it by user; "may print" is any member of a location whose `labels`
 * module is on, the server's `labels.use` role check is not modelled; a malformed print body is a
 * 400 before the key is looked at, the server checks the key's stored request first.
 */
import { LABEL_WEBHOOK_MAX_COPIES } from '@kept/shared';
import type { MockState } from '../mock/fixtures';
import { err, forbidden, type MockRoute, notFound, reply, route } from '../mock/kit';
import { labelWebhookPaths as p } from './paths';
import type {
  ContentsList,
  LabelWebhook,
  LabelWebhookInput,
  LabelWebhookReason,
  PrintLabelBody,
  PrintManyBody,
  PrintManyResult,
} from './types';

type Saved = { webhook: Omit<LabelWebhook, 'hasSecret'>; secret: string | null };
type Store = {
  saved: Map<string, Saved>;
  /** What the receiver does: undefined = takes every label. */
  failure: LabelWebhookReason | null;
  /** Answers by `<location>|<key>`, with the request they belong to. */
  replies: Map<string, { request: string; status: number; body: unknown }>;
  sent: { locationId: string; body: PrintLabelBody }[];
  /** Targets the receiver refuses, by id, with the reason (a print of several only). */
  refused: Map<string, LabelWebhookReason>;
  /** The jobs the receiver has seen, in order: the id and the labels (ids, in order). */
  jobs: { id: string; labels: string[]; test: boolean }[];
};
const stores = new WeakMap<MockState, Store>();
const storeOf = (state: MockState): Store => {
  let s = stores.get(state);
  if (!s) {
    s = {
      saved: new Map(),
      failure: null,
      replies: new Map(),
      sent: [],
      refused: new Map(),
      jobs: [],
    };
    stores.set(state, s);
  }
  return s;
};

/** The server's sentences for a delivery failure (`hintOf`). */
const hintOf = (reason: string): string | undefined =>
  ({
    timeout: 'The receiver did not answer in time.',
    network: 'The receiver could not be reached.',
    private_address: 'The address is on a private network, which this server does not allow.',
    redirect_refused: 'The receiver answered with a redirect, which Kept does not follow.',
  })[reason] ?? (/^http_\d+$/.test(reason) ? 'The receiver refused the label.' : undefined);

/** Makes the mock receiver fail every send with `reason`; `null` lets it take labels again. */
export function failLabelWebhook(state: MockState, reason: LabelWebhookReason | null): void {
  storeOf(state).failure = reason;
}

/** Makes the mock receiver refuse these targets of a print of several (`null`: takes them again). */
export function failLabelTargets(
  state: MockState,
  ids: readonly string[],
  reason: LabelWebhookReason | null,
): void {
  for (const id of ids) {
    if (reason) storeOf(state).refused.set(id, reason);
    else storeOf(state).refused.delete(id);
  }
}

/** The jobs the mock receiver has seen (print of several): the job id, its labels, test or not. */
export const labelJobs = (state: MockState) => storeOf(state).jobs;

/** The labels the mock receiver was sent, in order (a replay is not sent again). */
export const labelsSent = (state: MockState) => storeOf(state).sent;

/** For tests and the demo: a location with a label webhook already set up. */
export function seedLabelWebhook(
  state: MockState,
  locationId: string,
  opts: Partial<LabelWebhookInput> = {},
): void {
  storeOf(state).saved.set(locationId, {
    webhook: {
      url: opts.url ?? 'https://labels.example.com/print',
      headerName: opts.headerName ?? null,
      params: opts.params ?? {},
      updatedAt: new Date().toISOString(),
    },
    secret: typeof opts.secret === 'string' && opts.secret !== '' ? opts.secret : null,
  });
}

const viewOf = (s: Saved): LabelWebhook => ({ ...s.webhook, hasSecret: s.secret !== null });
const status = (reason: string) =>
  /^http_(\d+)$/.exec(reason) ? Number(reason.slice(5)) : undefined;

export function labelWebhookMockRoutes(state: MockState): MockRoute[] {
  const loc = (id: string) => state.locations.find((l) => l.id === id);
  /** 404 for a stranger, 403 below owner/admin. */
  const admin = (id: string) => {
    const role = loc(id)?.role;
    if (!role) return notFound();
    if (role !== 'owner' && role !== 'admin') return forbidden();
    return null;
  };
  /** Members of a location with the labels module (every member may print). */
  const member = (id: string) => {
    const l = loc(id);
    if (!l?.modules.includes('labels')) return notFound();
    return null;
  };
  const failureOf = (reason: LabelWebhookReason) => ({
    reason,
    ...(status(reason) !== undefined ? { status: status(reason) } : {}),
  });

  return [
    route('GET', p.config(':id'), ({ params }) => {
      const id = params.id as string;
      const refused = admin(id);
      if (refused) return refused;
      const s = storeOf(state).saved.get(id);
      return { webhook: s ? viewOf(s) : null };
    }),
    route('PUT', p.config(':id'), ({ params, body }) => {
      const id = params.id as string;
      const refused = admin(id);
      if (refused) return refused;
      const b = (body ?? {}) as LabelWebhookInput;
      const url = typeof b.url === 'string' ? b.url.trim() : '';
      if (!url) return err(400, 'validation', 'The request is not valid.');
      if (url.includes('private.example'))
        return err(
          400,
          'private_address',
          'That address is on a private network.',
          'Use an address this server may reach.',
        );
      const store = storeOf(state);
      const prior = store.saved.get(id);
      // The server's rules: omitted headerName/params are empty; a changed address or header name
      // drops the saved secret unless a new one comes along.
      const headerName = b.headerName?.trim() || null;
      const targetChanged =
        !prior || prior.webhook.url !== url || prior.webhook.headerName !== headerName;
      let secret: string | null;
      if (typeof b.secret === 'string' && b.secret !== '') secret = b.secret;
      else if (b.secret === null) secret = null;
      else secret = targetChanged ? null : (prior?.secret ?? null);
      const saved: Saved = {
        webhook: { url, headerName, params: b.params ?? {}, updatedAt: new Date().toISOString() },
        secret,
      };
      store.saved.set(id, saved);
      return { webhook: viewOf(saved) };
    }),
    route('DELETE', p.config(':id'), ({ params }) => {
      const id = params.id as string;
      const refused = admin(id);
      if (refused) return refused;
      return storeOf(state).saved.delete(id) ? reply(204) : notFound();
    }),
    route('GET', p.status(':id'), ({ params }) => {
      const id = params.id as string;
      const refused = member(id);
      if (refused) return refused;
      // A boolean: no address, no header name.
      return { configured: storeOf(state).saved.has(id) };
    }),
    route('POST', p.test(':id'), ({ params }) => {
      const id = params.id as string;
      const refused = admin(id);
      if (refused) return refused;
      const store = storeOf(state);
      if (!store.saved.has(id)) return notFound();
      const f = store.failure;
      return f
        ? { ok: false, ...(status(f) !== undefined ? { status: status(f) } : {}), error: f }
        : { ok: true, status: 200 };
    }),
    route('POST', p.print(':id'), ({ params, body, headers }) => {
      const id = params.id as string;
      const refused = member(id);
      if (refused) return refused;
      const store = storeOf(state);
      if (!store.saved.has(id)) return notFound();
      const b = (body ?? {}) as PrintLabelBody;
      const copies = b.copies ?? 1;
      if (
        !b.target ||
        (b.target.kind !== 'thing' && b.target.kind !== 'place') ||
        !Number.isInteger(copies) ||
        copies < 1 ||
        copies > LABEL_WEBHOOK_MAX_COPIES ||
        (b.test !== undefined && typeof b.test !== 'boolean')
      )
        return err(400, 'validation', 'The request is not valid.');
      const key = headers['idempotency-key'];
      const request = JSON.stringify([b.target.kind, b.target.id, copies, b.test === true]);
      if (key) {
        const stored = store.replies.get(`${id}|${key}`);
        if (stored) {
          if (stored.request !== request)
            return err(409, 'idempotency_mismatch', 'That key was used for another request.');
          return reply(stored.status, stored.body);
        }
      }
      let answer: { status: number; body: unknown };
      const f = store.failure;
      if (f) {
        answer = {
          status: 502,
          body: {
            ...failureOf(f),
            error: "The label webhook didn't accept the label.",
            code: 'webhook_failed',
            ...(hintOf(f) ? { hint: hintOf(f) } : {}),
          },
        };
      } else {
        store.sent.push({
          locationId: id,
          body: { target: b.target, copies, ...(b.test ? { test: true } : {}) },
        });
        // A label the receiver took counts as printed (the server marks its short ID), the first
        // time is kept; a refusal leaves it as it was, and a test never marks anything.
        const rows: { id: string; labelPrinted?: boolean }[] =
          b.target.kind === 'thing' ? state.inventory.things : state.inventory.places;
        const row = rows.find((x) => x.id === b.target.id);
        if (row && !b.test) row.labelPrinted = true;
        answer = { status: 200, body: { ok: true, status: 200 } };
      }
      if (key) store.replies.set(`${id}|${key}`, { request, ...answer });
      return reply(answer.status, answer.body);
    }),
    route('POST', p.printMany(':id'), ({ params, body, headers }) => {
      const id = params.id as string;
      const refused = member(id);
      if (refused) return refused;
      const store = storeOf(state);
      if (!store.saved.has(id)) return notFound();
      const b = (body ?? {}) as PrintManyBody;
      const copies = b.copies ?? 1;
      const targets = Array.isArray(b.targets) ? b.targets : [];
      if (
        targets.length < 1 ||
        targets.length > 100 ||
        targets.some((t) => t.kind !== 'thing' && t.kind !== 'place') ||
        new Set(targets.map((t) => `${t.kind}:${t.id}`)).size !== targets.length ||
        !Number.isInteger(copies) ||
        copies < 1 ||
        copies > LABEL_WEBHOOK_MAX_COPIES ||
        (b.job && b.job.offset + targets.length > b.job.total)
      )
        return err(400, 'validation', 'The request is not valid.');
      const key = headers['idempotency-key'];
      const request = JSON.stringify([targets, copies, b.test === true, b.job ?? null]);
      if (key) {
        const stored = store.replies.get(`${id}|${key}`);
        if (stored) {
          if (stored.request !== request)
            return err(409, 'idempotency_mismatch', 'That key was used for another request.');
          return reply(stored.status, stored.body);
        }
      }
      const rows = (kind: 'thing' | 'place'): { id: string; labelPrinted?: boolean }[] =>
        kind === 'thing' ? state.inventory.things : state.inventory.places;
      const results: PrintManyResult[] = [];
      const labels: string[] = [];
      let stopped = false;
      for (const t of targets) {
        const row = rows(t.kind).find((x) => x.id === t.id);
        if (!row) {
          results.push({ ...t, status: 'failed', error: 'not_found' });
          continue;
        }
        if (stopped) {
          results.push({ ...t, status: 'skipped' });
          continue;
        }
        const reason = store.failure ?? store.refused.get(t.id) ?? null;
        const http = reason ? status(reason) : undefined;
        if (reason && http === undefined) {
          results.push({ ...t, status: 'failed', error: reason });
          stopped = true;
        } else if (reason) {
          results.push({ ...t, status: 'rejected', receiverStatus: http, error: reason });
        } else {
          results.push({ ...t, status: 'sent', receiverStatus: 200 });
          labels.push(t.id);
          store.sent.push({
            locationId: id,
            body: { target: t, copies, ...(b.test ? { test: true } : {}) },
          });
          // As the single print: a label the receiver took is printed, but never by a test.
          if (!b.test) row.labelPrinted = true;
        }
      }
      const jobId = b.job?.id ?? `job-${store.jobs.length + 1}`;
      const known = store.jobs.find((j) => j.id === jobId);
      if (known) known.labels.push(...labels);
      else store.jobs.push({ id: jobId, labels, test: b.test === true });
      const answer = {
        status: 200,
        body: { job: { id: jobId, total: b.job?.total ?? labels.length }, results },
      };
      if (key) store.replies.set(`${id}|${key}`, { request, ...answer });
      return reply(answer.status, answer.body);
    }),
    route('GET', p.targets(':id'), ({ params, query }) => {
      const id = params.id as string;
      const refused = member(id);
      if (refused) return refused;
      const placeId = query.get('place');
      const containerId = query.get('container');
      if (!placeId === !containerId) return err(400, 'validation', 'The request is not valid.');
      const which = query.get('which') ?? 'unprinted';
      const depth = query.get('depth') ?? 'direct';
      const wantSelf = query.get('self') === '1';
      const { places, things } = state.inventory;
      const live = <T extends { deletedAt: string | null; locationId: string }>(x: T) =>
        x.deletedAt === null && x.locationId === id;
      const root = placeId
        ? places.find((x) => x.id === placeId && live(x))
        : things.find((x) => x.id === containerId && live(x));
      if (!root) return notFound();
      const byName = (a: { name: string | null }, b: { name: string | null }) =>
        (a.name ?? '').localeCompare(b.name ?? '', undefined, { numeric: true });
      const out: {
        kind: 'thing' | 'place';
        row: { id: string; name: string | null; shortCode: string | null; labelPrinted?: boolean };
      }[] = [];
      const thingWith = (t: (typeof things)[number]) => {
        out.push({ kind: 'thing', row: t });
        if (depth === 'all')
          for (const c of things.filter((x) => x.containerId === t.id && live(x)).sort(byName))
            thingWith(c);
      };
      const placeWith = (pl: (typeof places)[number], top: boolean) => {
        if (!top && !pl.isUnplaced) out.push({ kind: 'place', row: pl });
        for (const t of things.filter((x) => x.placeId === pl.id && live(x)).sort(byName))
          thingWith(t);
        if (depth === 'all')
          for (const k of places.filter((x) => x.parentId === pl.id && live(x)).sort(byName))
            placeWith(k, false);
      };
      if (placeId) placeWith(root as (typeof places)[number], true);
      else
        for (const t of things
          .filter((x) => x.containerId === containerId && live(x))
          .sort(byName)) {
          // A container's contents: depth `direct` lists what is in it, not what is in those.
          thingWith(t);
        }
      const wanted = out.filter((o) => which === 'all' || !o.row.labelPrinted);
      const mine = wantSelf && !('isUnplaced' in root && root.isUnplaced);
      const all = mine ? [{ kind: placeId ? 'place' : 'thing', row: root }, ...wanted] : wanted;
      const printable = all.filter((o) => o.kind === 'place' || o.row.shortCode !== null);
      const list: ContentsList = {
        targets: printable.map((o) => ({
          kind: o.kind as 'thing' | 'place',
          id: o.row.id,
          name: o.row.name ?? '',
          shortCode: o.row.shortCode,
        })),
        pending: all.length - printable.length,
        more: 0,
      };
      return list;
    }),
  ];
}
