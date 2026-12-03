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
  PrintJob,
  PrintJobTarget,
  PrintLabelBody,
  PrintManyBody,
} from './types';
import { PRINT_JOB_MAX } from './types';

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
  /** The print jobs made, by id, with who may read them. */
  printJobs: Map<string, { locationId: string; copies: number; job: PrintJob }>;
  /** While on, a new print job waits (`queued`) until `workLabelJob()` runs it. */
  holdJobs: boolean;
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
      printJobs: new Map(),
      holdJobs: false,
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

/** Makes a new print job wait until `workLabelJob()` runs it (`false`: runs at once, the default). */
export function holdLabelJobs(state: MockState, hold: boolean): void {
  storeOf(state).holdJobs = hold;
}

/** The jobs the mock receiver has seen (print of several): the job id, its labels, test or not. */
export const labelJobs = (state: MockState) => storeOf(state).jobs;

/** The labels the mock receiver was sent, in order (a replay is not sent again). */
export const labelsSent = (state: MockState) => storeOf(state).sent;

/** The ids of the print jobs made, in order. */
export const labelPrintJobIds = (state: MockState) => [...storeOf(state).printJobs.keys()];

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

type Row = {
  id: string;
  locationId: string;
  deletedAt: string | null;
  name: string | null;
  shortCode: string | null;
  labelPrinted?: boolean;
};
const rowOf = (state: MockState, kind: 'thing' | 'place', id: string): Row | undefined =>
  (kind === 'thing' ? state.inventory.things : state.inventory.places).find((x) => x.id === id) as
    | Row
    | undefined;

/** A furniture's compartments in counting order, with the furniture first when asked. */
function compartmentRefs(
  state: MockState,
  locationId: string,
  placeId: string,
  self: boolean,
): { kind: 'place'; id: string }[] {
  const root = state.inventory.places.find((x) => x.id === placeId);
  if (!root || root.locationId !== locationId || root.deletedAt) return [];
  const kids = state.inventory.places
    .filter((k) => k.parentId === placeId && !k.deletedAt && k.cell)
    .sort((a, b) => (a.cell?.n ?? 0) - (b.cell?.n ?? 0));
  return [...(self ? [root] : []), ...kids].map((x) => ({ kind: 'place' as const, id: x.id }));
}

/** What GET …/targets lists (the server's walk, as the mock has the inventory), or null. */
function contentsOf(
  state: MockState,
  locationId: string,
  q: {
    place: string | null;
    container: string | null;
    which: string;
    depth: string;
    self: boolean;
  },
): ContentsList | null {
  const { places, things } = state.inventory;
  const live = <T extends { deletedAt: string | null; locationId: string }>(x: T) =>
    x.deletedAt === null && x.locationId === locationId;
  const root = q.place
    ? places.find((x) => x.id === q.place && live(x))
    : things.find((x) => x.id === q.container && live(x));
  if (!root) return null;
  const all = q.depth === 'all';
  const byName = (a: { name: string | null }, b: { name: string | null }) =>
    (a.name ?? '').localeCompare(b.name ?? '', undefined, { numeric: true });
  const out: { kind: 'thing' | 'place'; row: Row }[] = [];
  const thingWith = (t: (typeof things)[number]) => {
    out.push({ kind: 'thing', row: t });
    if (all)
      for (const c of things.filter((x) => x.containerId === t.id && live(x)).sort(byName))
        thingWith(c);
  };
  const placeWith = (pl: (typeof places)[number], top: boolean) => {
    if (!top && !pl.isUnplaced) out.push({ kind: 'place', row: pl });
    for (const t of things.filter((x) => x.placeId === pl.id && live(x)).sort(byName)) thingWith(t);
    if (all)
      for (const k of places.filter((x) => x.parentId === pl.id && live(x)).sort(byName))
        placeWith(k, false);
  };
  if (q.place) placeWith(root as (typeof places)[number], true);
  else
    for (const t of things.filter((x) => x.containerId === q.container && live(x)).sort(byName))
      thingWith(t);
  const wanted = out.filter((o) => q.which === 'all' || !o.row.labelPrinted);
  const mine = q.self && !('isUnplaced' in root && root.isUnplaced);
  const list = mine ? [{ kind: q.place ? 'place' : 'thing', row: root as Row }, ...wanted] : wanted;
  const printable = list.filter((o) => o.kind === 'place' || o.row.shortCode !== null);
  const kept = printable.slice(0, PRINT_JOB_MAX);
  return {
    targets: kept.map((o) => ({
      kind: o.kind as 'thing' | 'place',
      id: o.row.id,
      name: o.row.name ?? '',
      shortCode: o.row.shortCode,
    })),
    pending: list.length - printable.length,
    more: printable.length - kept.length,
  };
}

/**
 * Works a print job off, the way the server's worker does: each pending target in order, the
 * receiver's refusals (`failLabelWebhook`, `failLabelTargets`), a place with no code given one,
 * what is taken marked printed (not in a test). `limit` stops after that many targets and leaves
 * the job `running` (a progress test); without it the job is done. A label that could not be
 * sent at all stops the rest as `skipped`.
 */
export function workLabelJob(state: MockState, printJobId: string, limit = Infinity): void {
  const store = storeOf(state);
  const found = store.printJobs.get(printJobId);
  if (!found) return;
  const { job, locationId, copies } = found;
  job.status = 'running';
  let stopped = false;
  let done = 0;
  for (const t of job.results) {
    if (t.status !== 'pending') continue;
    if (done >= limit) break;
    done += 1;
    const row = rowOf(state, t.kind, t.id);
    if (stopped || !row) {
      t.status = stopped ? 'skipped' : 'failed';
      if (!stopped) t.error = 'not_found';
      continue;
    }
    const reason = store.failure ?? store.refused.get(t.id) ?? null;
    const http = reason ? status(reason) : undefined;
    if (reason && http === undefined) {
      t.status = 'failed';
      t.error = reason;
      stopped = true;
    } else if (reason) {
      t.status = 'rejected';
      t.receiverStatus = http as number;
      t.error = reason;
    } else {
      if (!row.shortCode && !job.test)
        row.shortCode = `N${String(store.sent.length + 1).padStart(5, '0')}`;
      t.status = 'sent';
      t.receiverStatus = 200;
      if (row.shortCode) t.shortCode = row.shortCode;
      store.sent.push({
        locationId,
        body: { target: { kind: t.kind, id: t.id }, copies, ...(job.test ? { test: true } : {}) },
      });
      const seen = store.jobs.find((j) => j.id === job.id);
      if (seen) seen.labels.push(t.id);
      else store.jobs.push({ id: job.id, labels: [t.id], test: job.test });
      if (!job.test) row.labelPrinted = true;
    }
  }
  job.processed = job.results.filter(
    (t) => t.index !== null && t.status !== 'pending' && t.status !== 'sending',
  ).length;
  if (job.results.every((t) => t.status !== 'pending')) {
    job.status = 'done';
    job.finishedAt = new Date().toISOString();
  }
}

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
      const given = Array.isArray(b.targets) ? b.targets : null;
      if (
        (given === null) === (b.source === undefined) ||
        (given !== null && (given.length < 1 || given.length > PRINT_JOB_MAX)) ||
        (given?.some((t) => t.kind !== 'thing' && t.kind !== 'place') ?? false) ||
        (given !== null && new Set(given.map((t) => `${t.kind}:${t.id}`)).size !== given.length) ||
        !Number.isInteger(copies) ||
        copies < 1 ||
        copies > LABEL_WEBHOOK_MAX_COPIES ||
        (b.test !== undefined && typeof b.test !== 'boolean')
      )
        return err(400, 'validation', 'The request is not valid.');
      const key = headers['idempotency-key'];
      const request = JSON.stringify([given, b.source ?? null, copies, b.test === true]);
      if (key) {
        const stored = store.replies.get(`${id}|${key}`);
        if (stored) {
          if (stored.request !== request)
            return err(409, 'idempotency_mismatch', 'That key was used for another request.');
          return reply(stored.status, stored.body);
        }
      }
      const refs: { kind: 'thing' | 'place'; id: string }[] =
        given ??
        (() => {
          const src = b.source as NonNullable<PrintManyBody['source']>;
          if (src.type === 'compartments')
            return compartmentRefs(state, id, src.placeId, src.self === true);
          const list = contentsOf(state, id, {
            place: src.root.kind === 'place' ? src.root.id : null,
            container: src.root.kind === 'container' ? src.root.id : null,
            which: src.which ?? 'unprinted',
            depth: src.depth ?? 'all',
            self: src.self === true,
          });
          return list === null ? [] : list.targets.map((t) => ({ kind: t.kind, id: t.id }));
        })();
      if (refs.length === 0) return err(400, 'validation', 'There is nothing to print.');
      if (refs.length > PRINT_JOB_MAX)
        return err(400, 'validation', `A print job takes at most ${PRINT_JOB_MAX} labels.`);
      // What the server decides before the job exists, and the numbers over what is left.
      let index = 0;
      const targets: PrintJobTarget[] = refs.map((r) => {
        const row = rowOf(state, r.kind, r.id);
        if (!row || row.locationId !== id || row.deletedAt)
          return { ...r, index: null, status: 'failed', error: 'not_found' };
        if (!row.shortCode && r.kind === 'thing')
          return { ...r, index: null, status: 'failed', error: 'label_code_pending' };
        if (!row.shortCode && b.test === true)
          return { ...r, index: null, status: 'skipped', error: 'needs_label_code' };
        index += 1;
        return { ...r, index, status: 'pending' };
      });
      const printJobId = `print-job-${store.printJobs.size + 1}-${Math.random().toString(16).slice(2, 8)}`;
      const job: PrintJob = {
        id: printJobId,
        status: index === 0 ? 'done' : 'queued',
        test: b.test === true,
        copies,
        total: index,
        processed: 0,
        results: targets,
        error: null,
        createdAt: new Date().toISOString(),
        finishedAt: index === 0 ? new Date().toISOString() : null,
      };
      store.printJobs.set(printJobId, { locationId: id, copies, job });
      if (index > 0 && !store.holdJobs) workLabelJob(state, printJobId);
      const answer = {
        status: 202,
        body: { printJobId, total: index, notSendable: targets.filter((t) => t.index === null) },
      };
      if (key) store.replies.set(`${id}|${key}`, { request, ...answer });
      return reply(answer.status, answer.body);
    }),
    route('GET', p.printJob(':id', ':jobId'), ({ params }) => {
      const id = params.id as string;
      const refused = member(id);
      if (refused) return refused;
      const found = storeOf(state).printJobs.get(params.jobId as string);
      if (!found || found.locationId !== id) return notFound();
      return found.job;
    }),
    route('GET', p.targets(':id'), ({ params, query }) => {
      const id = params.id as string;
      const refused = member(id);
      if (refused) return refused;
      const placeId = query.get('place');
      const containerId = query.get('container');
      if (!placeId === !containerId) return err(400, 'validation', 'The request is not valid.');
      const list = contentsOf(state, id, {
        place: placeId,
        container: containerId,
        which: query.get('which') ?? 'unprinted',
        depth: query.get('depth') ?? 'all',
        self: query.get('self') === '1',
      });
      return list === null ? notFound() : list;
    }),
  ];
}
