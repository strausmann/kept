import { randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { TestApp } from '../../test/app.js';
import { type TestDb, testDb } from '../../test/db.js';
import { call, join, type Person, peopleApp, person, type RecordedJob } from '../../test/people.js';
import { createLocation, createThing, type Loc, ok, own, place } from '../../test/things.js';
import { limiterKey } from '../auth/sign-in-limiter.js';
import type { Keyring, MasterKey } from '../crypto/envelope.js';
import { fixedSecretKeys } from '../crypto/keyring.js';
import { withScope, withSystem } from '../db/scope.js';
import { createLogger } from '../http/logger.js';
import type { Resolve } from '../net/ssrf.js';
import { PRINTS_PER_MINUTE } from './limits.js';
import { type LabelPrintDeps, type LabelPrintOptions, runLabelPrintJob } from './print-worker.js';

// Printing several labels to a location's label webhook, one request per target (kept#624),
// through the front door and against a receiver on 127.0.0.1 that records every request and
// answers each as the test says. A print is a job on the job queue: the request makes it (202),
// the `label-print` worker (print-worker.ts, run here by `work()`) sends it, and the job's page
// says what became of every target. Tests for the request's checks, the numbering, the repeat of a
// key, the pace of the minute, a worker that stops and starts again, the test mode, and the
// listing of what "print the contents" of a place or container prints.

const SECRET = 'whsec_many_SECRET_0123456789';
const PARAMS = { printer: 'ql-820nwb', media: '62mm' };
const TIMEOUT_MS = 1500;

type Seen = { headers: http.IncomingHttpHeaders; json: Record<string, unknown> };
/** What the receiver does with its nth request (counting from 1): answer, drop the connection, or
 * hold it. */
type Answer = { status: number } | 'drop' | 'hang';

let db: TestDb;
let t: TestApp;
let receiver: http.Server;
let hookBase = '';
const seen: Seen[] = [];
let answerWith: (n: number, json: Record<string, unknown>) => Answer = () => ({ status: 201 });
const master: MasterKey = { key: randomBytes(32), keyVersion: 1 };
const keyring = new Map([[1, master.key]]) as Keyring;
const logLines: string[] = [];
let ivy: Person; // owns Home
let louis: Person; // member of Home
let talia: Person; // viewer of Home
let otto: Person; // owns Otto Home
let home: Loc;
let second: Loc; // ivy owns it too
let ottoHome: Loc;
let since = new Date();
const queued: RecordedJob[] = [];
let workerRan = 0;
let workerOptions: LabelPrintOptions = {};
const things: string[] = []; // five things of Home, each with a short code
let shelf: string; // a place of Home with a short code
let secondThing: string;
let ottoThing: string;

const publicAddress = [{ address: '93.184.216.34', family: 4 }];
const resolveHost: Resolve = (_host, cb) => cb(null, publicAddress);

const hookUrl = () => `${hookBase}/hook`;
const base = (over: Record<string, unknown> = {}) => ({
  url: hookUrl(),
  headerName: 'X-Api-Key',
  secret: SECRET,
  params: PARAMS,
  ...over,
});
const setPrivate = (on: boolean) =>
  own(
    db,
    `INSERT INTO public.instance_settings (key, value) VALUES ('ssrf_allow_private', $1)
     ON CONFLICT (key) DO UPDATE SET value = $1`,
    [String(on)],
  );
const put = (as: Person, body: Record<string, unknown> = base(), loc: Loc = home) =>
  call(t, `/api/v1/locations/${loc.id}/label-webhook`, { as, method: 'PUT', body });
const workerDeps = (options: LabelPrintOptions): LabelPrintDeps => ({
  pools: db.pools,
  secretKeys: () => fixedSecretKeys({ current: master, keyring }),
  publicUrl: 'https://kept.example',
  log: { info: () => {}, error: () => {} },
  options: { timeoutMs: TIMEOUT_MS, ...options },
});

/** The worker on one job, as pg-boss runs it (again, after a crash). */
const again = (printJobId: string, options: LabelPrintOptions = workerOptions) =>
  runLabelPrintJob(workerDeps(options), printJobId);

/** The `label-print` jobs the requests queued and the worker has not run yet, run now. */
async function work(options: LabelPrintOptions = workerOptions) {
  const jobs = queued.slice(workerRan);
  workerRan = queued.length;
  for (const j of jobs) {
    if (j.name === 'label-print')
      await again((j.data as { printJobId: string }).printJobId, options);
  }
}

const createJob = (
  as: Person,
  body: Record<string, unknown>,
  opts: { key?: string; loc?: Loc } = {},
) =>
  call(t, `/api/v1/locations/${(opts.loc ?? home).id}/label-webhook/print-many`, {
    as,
    method: 'POST',
    ...(opts.key ? { headers: { 'idempotency-key': opts.key } } : {}),
    body,
  });
const jobView = (as: Person, id: string, loc: Loc = home) =>
  call(t, `/api/v1/locations/${loc.id}/label-webhook/print-jobs/${id}`, { as });

/**
 * A print of `targets`, run to its end: the request (202), the worker, the job's page. What it
 * returns looks like the answer to a print that was sent at once (`{job, results}`), so a test
 * reads what became of each target; a request that is refused comes back as it was.
 */
async function printMany(
  as: Person,
  targets: { kind: string; id: string }[],
  extra: Record<string, unknown> = {},
  opts: { key?: string; loc?: Loc } = {},
) {
  const created = await createJob(as, { targets, ...extra }, opts);
  if (created.statusCode !== 202) return created;
  const { printJobId, total } = created.json() as { printJobId: string; total: number };
  await work();
  const view = await jobView(as, printJobId, opts.loc ?? home);
  const job = view.json() as { results: Record<string, unknown>[] };
  const results = job.results.map((r) => ({
    kind: r.kind,
    id: r.id,
    status: r.status,
    ...(r.receiverStatus !== undefined ? { receiverStatus: r.receiverStatus } : {}),
    ...(r.error !== undefined ? { error: r.error } : {}),
  }));
  const body = JSON.stringify({ job: { id: printJobId, total }, results });
  return {
    statusCode: view.statusCode,
    headers: created.headers,
    body,
    json: () => ({ job: { id: printJobId, total }, results, view: job }),
  } as unknown as Awaited<ReturnType<typeof call>>;
}
const printOne = (as: Person, target: { kind: string; id: string }, extra = {}) =>
  call(t, `/api/v1/locations/${home.id}/label-webhook/print`, {
    as,
    method: 'POST',
    body: { target, ...extra },
  });
const thingsOf = (ids: string[]) => ids.map((id) => ({ kind: 'thing', id }));
const auditOf = () =>
  own<{ action: string; diff: Record<string, { after?: unknown }>; entity_type: string }>(
    db,
    `SELECT action, diff, entity_type FROM public.audit_events
      WHERE location_id = $1 AND action = 'label_webhook.print' AND at >= $2 ORDER BY at, id`,
    [home.id, since],
  );
const printedAt = async (id: string, col: 'thing_id' | 'place_id' = 'thing_id') =>
  (
    await own<{ printed_at: Date | null }>(
      db,
      `SELECT printed_at FROM public.short_ids WHERE ${col} = $1 AND state = 'assigned' AND is_primary`,
      [id],
    )
  )[0]?.printed_at ?? null;
const unprintAll = () => own(db, 'UPDATE public.short_ids SET printed_at = NULL');
const idsSeen = () => seen.map((s) => s.json.id as string);
const deliveries = () => seen.map((s) => String(s.headers['kept-delivery']));

/** The receiver's refusal of every audit row of a print: the labels go out, the audit fails. */
async function refuseAudit<T>(fn: () => Promise<T>): Promise<T> {
  await own(
    db,
    `CREATE FUNCTION public.t_refuse_print_audit() RETURNS trigger LANGUAGE plpgsql AS
     $$ BEGIN RAISE EXCEPTION 'audit refused'; END $$`,
  );
  await own(
    db,
    `CREATE TRIGGER t_refuse_print_audit BEFORE INSERT ON public.audit_events
       FOR EACH ROW WHEN (NEW.action = 'label_webhook.print')
       EXECUTE FUNCTION public.t_refuse_print_audit()`,
  );
  try {
    return await fn();
  } finally {
    await own(db, 'DROP TRIGGER t_refuse_print_audit ON public.audit_events');
    await own(db, 'DROP FUNCTION public.t_refuse_print_audit()');
  }
}

const tokenOf = async (as: Person, scope: 'read' | 'write') => {
  const made = ok(
    await call(t, '/api/v1/tokens', {
      as,
      body: { name: `Script ${scope}`, scope, locationIds: [home.id] },
    }),
    201,
  ) as unknown as { secret: string };
  return (url: string, method: 'GET' | 'POST' = 'GET', body?: unknown) =>
    call(t, url, {
      method,
      ...(body !== undefined ? { body } : {}),
      headers: { authorization: `Bearer ${made.secret}` },
    });
};

beforeAll(async () => {
  db = await testDb();
  await db.reset();
  receiver = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const json = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      seen.push({ headers: req.headers, json });
      const a = answerWith(seen.length, json);
      if (a === 'drop') req.socket.destroy();
      else if (a === 'hang') return;
      else
        res
          .writeHead(a.status, { 'content-type': 'text/plain' })
          .end(a.status < 300 ? '' : 'RECEIVER-BODY-MARK');
    });
  });
  await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r));
  hookBase = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`;
  t = await peopleApp(db, {
    sent: queued,
    publicUrl: 'https://kept.example',
    secretKeys: fixedSecretKeys({ current: master, keyring }),
    labelWebhookTimeoutMs: TIMEOUT_MS,
    labelWebhookResolve: resolveHost,
    logger: createLogger(
      { KEPT_LOG_LEVEL: 'debug', KEPT_LOG_FORMAT: 'json' },
      { write: (line: string) => void logLines.push(line) },
    ),
  });
  ivy = await person(t, db, 'ivy');
  louis = await person(t, db, 'louis');
  talia = await person(t, db, 'talia');
  otto = await person(t, db, 'otto');
  home = await createLocation(t, db, ivy, 'complete', 'Home');
  second = await createLocation(t, db, ivy, 'complete', 'Second');
  ottoHome = await createLocation(t, db, otto, 'complete', 'Otto Home');
  await join(db, home.id, louis.userId, 'member');
  await join(db, home.id, talia.userId, 'viewer');
  await setPrivate(true);
  shelf = await place(db, home, 'Shelf');
  await own(
    db,
    `INSERT INTO public.short_ids (code, location_id, place_id) VALUES ('P3H8WN', $1, $2)`,
    [home.id, shelf],
  );
  for (const name of ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo']) {
    things.push((await createThing(t, ivy, home, { name })).id);
  }
  secondThing = (await createThing(t, ivy, second, { name: 'Second thing' })).id;
  ottoThing = (await createThing(t, otto, ottoHome, { name: 'Otto thing' })).id;
});

beforeEach(async () => {
  since = new Date();
  workerRan = queued.length;
  workerOptions = {};
  seen.length = 0;
  logLines.length = 0;
  answerWith = () => ({ status: 201 });
  await setPrivate(true);
  await own(db, 'DELETE FROM public.label_webhooks');
  await own(db, `DELETE FROM public.location_modules WHERE module = 'labels'`);
  await db.pools.auth.query('DELETE FROM auth.sign_in_failures WHERE key = ANY ($1)', [
    [home, second, ottoHome].map((l) => limiterKey('label-webhook-print', l.id)),
  ]);
});

afterAll(async () => {
  await t.app.close();
  await new Promise<void>((r) => receiver.close(() => r()));
});

type Results = {
  kind: string;
  id: string;
  status: string;
  receiverStatus?: number;
  error?: string;
}[];

describe('print many: what goes out, in what order', () => {
  it('print_many_sends_one_request_per_target_in_the_single_format', async () => {
    ok(await put(ivy));
    const targets = [
      { kind: 'thing', id: things[0] as string },
      { kind: 'place', id: shelf },
      { kind: 'thing', id: things[1] as string },
    ];
    // What a single print of each sends.
    for (const target of targets) ok(await printOne(ivy, target, { copies: 3 }));
    const single = seen.splice(0);
    const res = ok(await printMany(ivy, targets, { copies: 3 }));
    expect(seen).toHaveLength(3);
    expect(seen.map((s) => s.json.id)).toEqual(targets.map((x) => x.id)); // in the order given
    // Each is byte-for-byte the single print's, but for this send's own job, delivery and time.
    const plain = (s: Seen) => ({
      headers: {
        ...s.headers,
        'kept-delivery': undefined,
        'kept-signature': undefined, // signs the body, which differs by the job and the time
        'content-length': undefined,
      },
      json: { ...s.json, job: undefined, sent_at: undefined },
    });
    expect(seen.map(plain)).toEqual(single.map(plain));
    expect(res.results).toEqual(
      targets.map((x) => ({ ...x, status: 'sent', receiverStatus: 201 })),
    );
    expect(JSON.stringify(res)).not.toContain(SECRET);
  });

  it('print_many_marks_each_sent_target_printed', async () => {
    ok(await put(ivy));
    await unprintAll();
    const ids = things.slice(0, 3);
    ok(await printMany(ivy, [...thingsOf(ids), { kind: 'place', id: shelf }]));
    for (const id of ids) expect(await printedAt(id), id).not.toBeNull();
    expect(await printedAt(shelf, 'place_id')).not.toBeNull();
    expect(await printedAt(things[3] as string)).toBeNull(); // not asked for
  });

  it('receiver_error_on_one_target_does_not_stop_the_rest', async () => {
    ok(await put(ivy));
    await unprintAll();
    answerWith = (n) => ({ status: n === 2 ? 500 : 201 });
    const ids = things.slice(0, 3);
    const res = ok(await printMany(ivy, thingsOf(ids)));
    expect((res.results as Results).map((r) => [r.status, r.receiverStatus, r.error])).toEqual([
      ['sent', 201, undefined],
      ['rejected', 500, 'http_500'],
      ['sent', 201, undefined],
    ]);
    expect(seen).toHaveLength(3);
    expect(await printedAt(ids[0] as string)).not.toBeNull();
    expect(await printedAt(ids[1] as string)).toBeNull(); // the receiver refused it
    expect(await printedAt(ids[2] as string)).not.toBeNull();
    // Never what the receiver wrote.
    expect(JSON.stringify(res)).not.toContain('RECEIVER-BODY-MARK');
    expect((await auditOf()).map((a) => a.diff.status?.after)).toEqual([
      'sent',
      'http_500',
      'sent',
    ]);
  });

  it('connection_error_stops_the_rest_as_skipped', async () => {
    ok(await put(ivy));
    await unprintAll();
    answerWith = (n) => (n === 2 ? 'drop' : { status: 201 });
    const ids = things.slice(0, 4);
    const res = ok(await printMany(ivy, thingsOf(ids)));
    expect((res.results as Results).map((r) => [r.status, r.error])).toEqual([
      ['sent', undefined],
      ['failed', 'network'],
      ['skipped', undefined],
      ['skipped', undefined],
    ]);
    expect(seen).toHaveLength(2); // nothing was sent after the one that could not be
    expect(await printedAt(ids[2] as string)).toBeNull();
    // Only what was tried is audited: the one that went and the one that could not.
    expect((await auditOf()).map((a) => a.diff.status?.after)).toEqual(['sent', 'network']);
  });

  it('a_receiver_that_hangs_costs_one_timeout_not_one_for_each', async () => {
    ok(await put(ivy));
    answerWith = () => 'hang';
    const started = Date.now();
    const res = ok(await printMany(ivy, thingsOf(things.slice(0, 4))));
    expect((res.results as Results).map((r) => [r.status, r.error])).toEqual([
      ['failed', 'timeout'],
      ['skipped', undefined],
      ['skipped', undefined],
      ['skipped', undefined],
    ]);
    expect(seen).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(TIMEOUT_MS * 3);
  });

  it('print_many_checks_rights_per_target', async () => {
    ok(await put(ivy));
    const gone = (await createThing(t, ivy, home, { name: 'Gone' })).id;
    await own(db, 'UPDATE public.things SET deleted_at = now() WHERE id = $1', [gone]);
    const bare = (await createThing(t, ivy, home, { name: 'Bare' })).id;
    await own(db, `UPDATE public.short_ids SET state = 'retired' WHERE thing_id = $1`, [bare]);
    const list = [
      { kind: 'thing', id: things[0] as string },
      { kind: 'thing', id: secondThing }, // another location of the same person
      { kind: 'thing', id: ottoThing }, // someone else's, out of sight
      { kind: 'thing', id: gone },
      { kind: 'thing', id: bare }, // no short code yet
      { kind: 'place', id: randomUUID() },
      { kind: 'thing', id: things[1] as string },
    ];
    const res = ok(await printMany(louis, list));
    expect((res.results as Results).map((r) => [r.status, r.error])).toEqual([
      ['sent', undefined],
      ['failed', 'not_found'],
      ['failed', 'not_found'],
      ['failed', 'not_found'],
      ['failed', 'label_code_pending'],
      ['failed', 'not_found'],
      ['sent', undefined],
    ]);
    // Only the two readable ones went out, and they are a job of two, not of seven.
    expect(idsSeen()).toEqual([things[0], things[1]]);
    expect(seen.map((s) => s.json.job)).toMatchObject([
      { index: 1, total: 2 },
      { index: 2, total: 2 },
    ]);
    expect(await auditOf()).toHaveLength(2); // what failed before a send is not an attempt
    // The call itself: a viewer may not print, a stranger finds no such location, an unset-up
    // location has nothing to print to.
    expect((await printMany(talia, thingsOf([things[0] as string]))).statusCode).toBe(403);
    expect((await printMany(otto, thingsOf([things[0] as string]))).statusCode).toBe(404);
    await own(db, 'DELETE FROM public.label_webhooks');
    expect((await printMany(ivy, thingsOf([things[0] as string]))).statusCode).toBe(404);
    expect(seen).toHaveLength(2);
  });

  it('print_many_gives_a_place_without_a_short_code_one_and_audits_it', async () => {
    ok(await put(ivy));
    const bare = await place(db, home, 'No code yet');
    const codes = () =>
      own<{ code: string }>(
        db,
        `SELECT code FROM public.short_ids WHERE place_id = $1 AND is_primary AND state = 'assigned'`,
        [bare],
      );
    expect(await codes()).toHaveLength(0);
    const res = ok(await printMany(louis, [{ kind: 'place', id: bare }]));
    expect((res.results as Results)[0]).toMatchObject({ status: 'sent' });
    const [made] = await codes();
    expect(seen[0]?.json).toMatchObject({ kind: 'place', id: bare, short_code: made?.code });
    const labelled = await own<{ actor_type: string }>(
      db,
      `SELECT actor_type FROM public.audit_events WHERE action = 'place.label' AND at >= $1`,
      [since],
    );
    expect(labelled).toHaveLength(1);
    // A place of another location, the unplaced place and one in the trash are not given one.
    const elsewhere = await place(db, second, 'Elsewhere');
    const res2 = ok(
      await printMany(ivy, [
        { kind: 'place', id: elsewhere },
        { kind: 'place', id: home.unplacedId },
      ]),
    );
    expect((res2.results as Results).map((r) => r.error)).toEqual(['not_found', 'not_found']);
    expect(
      await own(db, 'SELECT 1 FROM public.short_ids WHERE place_id = ANY ($1::uuid[])', [
        [elsewhere, home.unplacedId],
      ]),
    ).toHaveLength(0);
  });

  it('print_many_bounds', async () => {
    ok(await put(ivy));
    const one = thingsOf([things[0] as string]);
    const bad = async (body: Record<string, unknown>, why: string) => {
      const res = await call(t, `/api/v1/locations/${home.id}/label-webhook/print-many`, {
        as: ivy,
        method: 'POST',
        body,
      });
      expect(res.statusCode, `${why}: ${res.body}`).toBe(400);
    };
    await bad({ targets: [] }, 'no targets');
    await bad(
      { targets: Array.from({ length: 501 }, () => ({ kind: 'thing', id: randomUUID() })) },
      '501 targets',
    );
    await bad({ copies: 1 }, 'neither targets nor a source');
    await bad(
      { targets: one, source: { type: 'compartments', placeId: shelf } },
      'both targets and a source',
    );
    await bad({ targets: one, copies: 0 }, 'copies 0');
    await bad({ targets: one, copies: 100 }, 'copies 100');
    await bad({ targets: one, copies: 1.5 }, 'copies 1.5');
    await bad({ targets: [...one, ...one] }, 'a target twice');
    await bad({ targets: [{ kind: 'box', id: things[0] }] }, 'a kind that is not one');
    await bad({ targets: [{ kind: 'thing', id: 'nope' }] }, 'not an id');
    await bad({ targets: one, test: 'yes' }, 'test is a boolean');
    await bad({ targets: one, extra: 1 }, 'an unknown field');
    // A job is made by the server; a caller can no longer name one, or split a list into calls.
    await bad(
      { targets: one, job: { id: randomUUID(), offset: 0, total: 1 } },
      'a job of their own',
    );
    expect(seen).toHaveLength(0);
    // The edges: one target, 99 copies; 500 targets (none of them there: nothing to send, and a
    // job of nothing is done at once and never queued).
    ok(await printMany(ivy, one, { copies: 99 }));
    expect(seen[0]?.json.copies).toBe(99);
    const most = Array.from({ length: 500 }, () => ({ kind: 'thing', id: randomUUID() }));
    const before = queued.length;
    const res = ok(await printMany(ivy, most));
    expect((res.results as Results).every((r) => r.status === 'failed')).toBe(true);
    expect((res.view as { status: string }).status).toBe('done');
    expect(queued.length).toBe(before);
    expect(seen).toHaveLength(1);
  });
});

describe('print many: repeating a call, the minute, who may', () => {
  const keyed = (key: string, extra: Record<string, unknown> = {}, ids = things.slice(0, 3)) =>
    printMany(ivy, thingsOf(ids), extra, { key });

  it('print_many_replays_with_same_idempotency_key', async () => {
    ok(await put(ivy));
    const one = await keyed('many-key-1');
    const two = await keyed('many-key-1');
    expect(one.statusCode).toBe(200);
    expect(two.body).toBe(one.body);
    expect(two.headers['idempotent-replayed']).toBe('true');
    expect(one.headers['idempotent-replayed']).toBeUndefined();
    expect(seen).toHaveLength(3); // the repeat sent nothing
    expect(await auditOf()).toHaveLength(3); // and wrote nothing
    expect((await keyed('many-key-2')).statusCode).toBe(200);
    expect(seen).toHaveLength(6);
    const mismatch = await keyed('many-key-1', { copies: 5 });
    expect(mismatch.statusCode).toBe(409);
    expect(mismatch.json()).toMatchObject({ code: 'idempotency_mismatch' });
    expect(seen).toHaveLength(6);
  });

  it('delivery_ids_differ_per_target_and_a_restart_repeats_the_one_it_was_in', async () => {
    ok(await put(ivy));
    const created = ok(await createJob(ivy, { targets: thingsOf(things.slice(0, 3)) }), 202);
    const id = created.printJobId as string;
    // The worker dies after the second label went out and before it was recorded.
    await expect(
      again(id, {
        afterSend: (position) => {
          if (position === 1) throw new Error('the worker died');
        },
      }),
    ).rejects.toThrow('the worker died');
    expect(seen).toHaveLength(2);
    // pg-boss runs the job again: it carries on at the second label, with the delivery it had.
    await again(id);
    const all = deliveries();
    expect(all).toHaveLength(4); // 1st, 2nd, 2nd again, 3rd
    expect(all[2]).toBe(all[1]);
    expect(new Set(all).size).toBe(3); // one per target
    expect(idsSeen()).toEqual([things[0], things[1], things[1], things[2]]);
    // Nothing lost, no gap in the numbering, and the repeat is the same job's.
    expect(seen.map((x) => (x.json.job as { index: number }).index)).toEqual([1, 2, 2, 3]);
    expect(new Set(seen.map((x) => (x.json.job as { id: string }).id))).toEqual(new Set([id]));
    const view = ok(await jobView(ivy, id));
    expect(view.status).toBe('done');
    expect((view.results as Results).map((r) => r.status)).toEqual(['sent', 'sent', 'sent']);
    expect(await auditOf()).toHaveLength(3); // recorded once each
    // A job that is done is not worked again.
    await again(id);
    expect(seen).toHaveLength(4);
  });

  it('the_minute_slows_the_worker_down_it_does_not_stop_it', async () => {
    ok(await put(ivy));
    const key = limiterKey('label-webhook-print', home.id);
    const sentAtWait: number[] = [];
    // Waiting for the next minute is the clock moving: the window is put in the past instead.
    const sleep = async (ms: number) => {
      sentAtWait.push(seen.length);
      expect(ms).toBeGreaterThan(0);
      await db.pools.auth.query(
        `UPDATE auth.sign_in_failures SET window_start = now() - interval '61 seconds' WHERE key = $1`,
        [key],
      );
    };
    workerOptions = { printsPerMinute: 3, sleep };
    const res = ok(await printMany(ivy, thingsOf(things.slice(0, 5))));
    // Three in the first minute, then it waited, then the other two.
    expect(sentAtWait).toEqual([3]);
    expect((res.results as Results).map((r) => r.status)).toEqual(Array(5).fill('sent'));
    expect(idsSeen()).toEqual(things.slice(0, 5));
    expect((res.view as { status: string }).status).toBe('done');
  });

  it('two_jobs_at_once_share_the_minutes_budget', async () => {
    ok(await put(ivy));
    const key = limiterKey('label-webhook-print', home.id);
    const reservedAtWait: number[] = [];
    const sleep = async () => {
      reservedAtWait.push(
        (
          await db.pools.auth.query<{ count: number }>(
            'SELECT count FROM auth.sign_in_failures WHERE key = $1',
            [key],
          )
        ).rows[0]?.count ?? 0,
      );
      await db.pools.auth.query(
        `UPDATE auth.sign_in_failures SET window_start = now() - interval '61 seconds' WHERE key = $1`,
        [key],
      );
    };
    const a = ok(await createJob(ivy, { targets: thingsOf(things.slice(0, 4)) }), 202);
    const b = ok(await createJob(louis, { targets: thingsOf(things.slice(0, 4)) }), 202);
    const options = { printsPerMinute: 5, sleep };
    await Promise.all([
      again(a.printJobId as string, options),
      again(b.printJobId as string, options),
    ]);
    // Together they never took more than the five of the first minute before waiting.
    expect(reservedAtWait[0]).toBe(5);
    expect(seen).toHaveLength(8);
    for (const job of [a, b]) {
      const view = ok(await jobView(ivy, job.printJobId as string));
      expect((view.results as Results).every((r) => r.status === 'sent')).toBe(true);
    }
  });

  it('token_write_can_print_many_read_cannot', async () => {
    ok(await put(ivy));
    const url = `/api/v1/locations/${home.id}/label-webhook`;
    const body = { targets: thingsOf(things.slice(0, 2)) };
    const writer = await tokenOf(louis, 'write');
    const res = await writer(`${url}/print-many`, 'POST', body);
    expect(res.statusCode, res.body).toBe(202);
    await work();
    expect(seen).toHaveLength(2);
    // What it printed is in the audit as the token's, and the token may read how the job went.
    expect((await auditOf()).at(-1)).toMatchObject({ action: 'label_webhook.print' });
    const reader = await tokenOf(louis, 'read');
    const jobId = res.json().printJobId as string;
    expect((await reader(`${url}/print-jobs/${jobId}`)).statusCode).toBe(200);
    const queuedBefore = queued.length;
    const refused = await reader(`${url}/print-many`, 'POST', body);
    expect(refused.statusCode).toBe(403);
    expect(queued.length).toBe(queuedBefore); // no job was made
    expect(seen).toHaveLength(2);
    // What a print lists stays the app's.
    const targets = await writer(`${url}/targets?place=${shelf}`);
    expect(targets.statusCode).toBe(403);
    expect(targets.json().hint).toContain('not open to tokens');
  });

  it('print_many_needs_a_module_that_is_on_and_a_webhook_that_is_set_up', async () => {
    ok(await put(ivy));
    await own(
      db,
      `INSERT INTO public.location_modules (location_id, module, enabled) VALUES ($1, 'labels', false)`,
      [home.id],
    );
    const res = await printMany(ivy, thingsOf([things[0] as string]));
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ code: 'module_off' });
    expect(seen).toHaveLength(0);
  });

  it('no_secret_in_results_or_audit', async () => {
    ok(await put(ivy));
    answerWith = (n) => ({ status: n === 2 ? 500 : 201 });
    const res = await printMany(ivy, thingsOf(things.slice(0, 3)), {}, { key: 'secret-many' });
    const replay = await printMany(ivy, thingsOf(things.slice(0, 3)), {}, { key: 'secret-many' });
    const text = [res.body, replay.body, JSON.stringify(await auditOf())].join('\n');
    for (const leaked of [
      SECRET,
      hookUrl(),
      '127.0.0.1',
      'ql-820nwb',
      '62mm',
      'RECEIVER-BODY-MARK',
    ]) {
      expect(text, leaked).not.toContain(leaked);
    }
    expect(logLines.join('\n')).not.toContain(SECRET);
    expect(logLines.join('\n')).not.toContain('RECEIVER-BODY-MARK');
    // The secret went to the receiver, in its header, and nowhere else.
    expect(seen[0]?.headers['x-api-key']).toBe(SECRET);
  });
});

describe('print many: the job each request belongs to', () => {
  it('every_request_carries_job_id_index_total', async () => {
    ok(await put(ivy));
    const res = ok(await printMany(ivy, thingsOf(things.slice(0, 4))));
    const jobs = seen.map((s) => s.json.job as { id: string; index: number; total: number });
    expect(jobs.map((j) => [j.index, j.total])).toEqual([
      [1, 4],
      [2, 4],
      [3, 4],
      [4, 4],
    ]);
    expect(new Set(jobs.map((j) => j.id)).size).toBe(1);
    expect(jobs[0]?.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(res.job).toEqual({ id: jobs[0]?.id, total: 4 });
    // Another call is another job.
    ok(await printMany(ivy, thingsOf(things.slice(0, 2))));
    expect((seen[4]?.json.job as { id: string } | undefined)?.id).not.toBe(jobs[0]?.id);
  });

  it('a_retry_with_the_same_key_creates_no_second_job_and_sends_nothing_twice', async () => {
    ok(await put(ivy));
    const body = { targets: thingsOf(things.slice(0, 2)) };
    const one = await createJob(ivy, body, { key: 'job-many-1' });
    const two = await createJob(ivy, body, { key: 'job-many-1' });
    expect([one.statusCode, two.statusCode]).toEqual([202, 202]);
    expect(two.headers['idempotent-replayed']).toBe('true');
    expect(one.headers['idempotent-replayed']).toBeUndefined();
    expect(two.json().printJobId).toBe(one.json().printJobId); // the same job
    await work();
    expect(seen).toHaveLength(2);
    const jobs = await own<{ n: number }>(
      db,
      'SELECT count(*)::int AS n FROM public.label_print_jobs WHERE location_id = $1 AND created_at >= $2',
      [home.id, since],
    );
    expect(jobs[0]?.n).toBe(1);
    // Two of them at once: still one job, and one send.
    const [x, y] = await Promise.all([
      createJob(ivy, body, { key: 'job-many-2' }),
      createJob(ivy, body, { key: 'job-many-2' }),
    ]);
    const made = [x, y].filter((r) => r.statusCode === 202);
    expect(made.length).toBeGreaterThanOrEqual(1);
    expect(new Set(made.map((r) => r.json().printJobId)).size).toBe(1);
    await work();
    expect(seen).toHaveLength(4);
    // The same key for another request is refused, and makes no job.
    const mismatch = await createJob(ivy, { ...body, copies: 5 }, { key: 'job-many-1' });
    expect(mismatch.statusCode).toBe(409);
  });

  it('the_numbers_have_no_gap_when_a_target_is_not_found_or_not_sendable', async () => {
    ok(await put(ivy));
    const list = [
      { kind: 'thing', id: things[0] as string },
      { kind: 'thing', id: randomUUID() }, // not there
      { kind: 'thing', id: things[1] as string },
      { kind: 'thing', id: ottoThing }, // not theirs
      { kind: 'thing', id: things[2] as string },
    ];
    const created = ok(await createJob(ivy, { targets: list }), 202);
    // Said at once, with the request: what cannot be sent, and how many can.
    expect(created.total).toBe(3);
    expect((created.notSendable as Results).map((r) => [r.id, r.status, r.error])).toEqual([
      [list[1]?.id, 'failed', 'not_found'],
      [list[3]?.id, 'failed', 'not_found'],
    ]);
    await work();
    expect(seen.map((x) => x.json.job)).toMatchObject([
      { index: 1, total: 3 },
      { index: 2, total: 3 },
      { index: 3, total: 3 },
    ]);
    const view = ok(await jobView(ivy, created.printJobId as string));
    expect((view.results as { index: number | null }[]).map((r) => r.index)).toEqual([
      1,
      null,
      2,
      null,
      3,
    ]);
    expect(view.processed).toBe(3);
  });

  it('a_job_whose_webhook_is_gone_fails_without_sending', async () => {
    ok(await put(ivy));
    const created = ok(await createJob(ivy, { targets: thingsOf(things.slice(0, 2)) }), 202);
    await own(db, 'DELETE FROM public.label_webhooks');
    await work();
    expect(seen).toHaveLength(0);
    const view = ok(await jobView(ivy, created.printJobId as string));
    expect(view).toMatchObject({ status: 'failed', error: 'webhook_unusable' });
    expect((view.results as Results).map((r) => r.status)).toEqual(['skipped', 'skipped']);
  });

  it('resend_unprinted_is_a_new_job_with_its_own_total', async () => {
    ok(await put(ivy));
    await unprintAll();
    answerWith = (n) => ({ status: n === 2 || n === 4 ? 500 : 201 });
    const ids = things.slice(0, 4);
    const first = ok(await printMany(ivy, thingsOf(ids), {}, { key: 'resend-1' }));
    const left = (first.results as Results).filter((r) => r.status !== 'sent').map((r) => r.id);
    expect(left).toEqual([ids[1], ids[3]]);
    answerWith = () => ({ status: 201 });
    seen.length = 0;
    ok(await printMany(ivy, thingsOf(left), {}, { key: 'resend-2' }));
    const jobs = seen.map((s) => s.json.job as { id: string; index: number; total: number });
    expect(jobs.map((j) => [j.index, j.total])).toEqual([
      [1, 2],
      [2, 2],
    ]);
    expect((first.job as { id: string }).id).not.toBe(jobs[0]?.id);
    expect(await printedAt(ids[1] as string)).not.toBeNull();
  });
});

describe('print many: a test send', () => {
  it('print_and_print_many_accept_test_flag_and_mark_every_request_test', async () => {
    ok(await put(ivy));
    await unprintAll();
    ok(await printMany(ivy, thingsOf(things.slice(0, 3)), { test: true }));
    expect(seen).toHaveLength(3);
    for (const s of seen) {
      expect(s.json.test).toBe(true);
      expect(s.headers['kept-test']).toBe('true');
    }
    // The label itself is what a real print sends.
    const real = ok(await printMany(ivy, thingsOf([things[0] as string])));
    expect(real.job).toBeDefined();
    const [marked, plain] = [seen[0], seen[3]];
    expect(plain?.json.test).toBe(false);
    expect(plain?.headers['kept-test']).toBeUndefined();
    const strip = (j: Record<string, unknown> | undefined) => ({
      ...j,
      test: undefined,
      job: undefined,
      sent_at: undefined,
    });
    expect(strip(marked?.json)).toEqual(strip(plain?.json));
  });

  it('test_print_gives_no_place_a_short_code', async () => {
    ok(await put(ivy));
    const bare = await place(db, home, 'No code in a test');
    const labelled = () => own(db, 'SELECT 1 FROM public.short_ids WHERE place_id = $1', [bare]);
    const list = [
      { kind: 'thing', id: things[0] as string },
      { kind: 'place', id: bare },
      { kind: 'thing', id: things[1] as string },
    ];
    const created = ok(await createJob(ivy, { targets: list, test: true }), 202);
    // Said at once: skipped, with its reason, and not counted in the job.
    expect(created.total).toBe(2);
    expect((created.notSendable as Results).map((r) => [r.id, r.status, r.error])).toEqual([
      [bare, 'skipped', 'needs_label_code'],
    ]);
    await work();
    expect(idsSeen()).toEqual([things[0], things[1]]);
    expect(seen.map((x) => x.json.job)).toMatchObject([
      { index: 1, total: 2 },
      { index: 2, total: 2 },
    ]);
    // Nothing was changed: no code, and no "label this place" in the history.
    expect(await labelled()).toHaveLength(0);
    const labels = await own(
      db,
      `SELECT 1 FROM public.audit_events WHERE action = 'place.label' AND at >= $1`,
      [since],
    );
    expect(labels).toHaveLength(0);
    // The same place in a real print is given its code, when its label is sent.
    ok(await printMany(ivy, [{ kind: 'place', id: bare }]));
    expect(await labelled()).toHaveLength(1);
  });

  it('a_job_that_is_refused_gives_no_place_a_short_code', async () => {
    ok(await put(ivy));
    const bare = await place(db, home, 'Refused with the rest');
    const res = await createJob(talia, { targets: [{ kind: 'place', id: bare }] }); // a viewer
    expect(res.statusCode).toBe(403);
    const none = await createJob(ivy, { targets: [{ kind: 'place', id: bare }] }, {});
    expect(none.statusCode).toBe(202);
    // Made, queued, not run: nothing has been given a code yet.
    expect(
      await own(db, 'SELECT 1 FROM public.short_ids WHERE place_id = $1', [bare]),
    ).toHaveLength(0);
    await work();
    expect(
      await own(db, 'SELECT 1 FROM public.short_ids WHERE place_id = $1', [bare]),
    ).toHaveLength(1);
  });

  it('test_print_marks_nothing_printed', async () => {
    ok(await put(ivy));
    await unprintAll();
    ok(
      await printMany(ivy, [...thingsOf(things.slice(0, 2)), { kind: 'place', id: shelf }], {
        test: true,
      }),
    );
    expect(seen).toHaveLength(3);
    for (const id of things.slice(0, 2)) expect(await printedAt(id)).toBeNull();
    expect(await printedAt(shelf, 'place_id')).toBeNull();
  });

  // catalogue: POST /api/v1/locations/:id/label-webhook/print-many
  it('test_print_audit_says_test', async () => {
    ok(await put(ivy));
    // The test job is made by the route itself (the catalogue's case calls its route), run by the worker.
    const made = await createJob(ivy, { targets: thingsOf(things.slice(0, 2)), test: true });
    expect(made.statusCode).toBe(202);
    await work();
    ok(await printMany(ivy, thingsOf(things.slice(2, 3))));
    const rows = await auditOf();
    expect(rows).toHaveLength(3);
    expect(rows.slice(0, 2).map((r) => r.diff.test?.after)).toEqual([true, true]);
    expect(rows[2]?.diff).not.toHaveProperty('test');
    expect(rows.map((r) => r.diff.id?.after)).toEqual(things.slice(0, 3));
    expect(rows[0]).toMatchObject({ action: 'label_webhook.print', entity_type: 'label_webhook' });
  });

  it('test_print_counts_against_label_limit', async () => {
    ok(await put(ivy));
    const key = limiterKey('label-webhook-print', home.id);
    ok(await printMany(ivy, thingsOf(things.slice(0, 3)), { test: true }));
    const count = (
      await db.pools.auth.query<{ count: number }>(
        'SELECT count FROM auth.sign_in_failures WHERE key = $1',
        [key],
      )
    ).rows[0]?.count;
    expect(count).toBe(3);
  });
});

describe('what "print the contents" prints', () => {
  const targetsUrl = (q: string, loc: Loc = home) =>
    `/api/v1/locations/${loc.id}/label-webhook/targets?${q}`;
  const list = (as: Person, q: string, loc: Loc = home) => call(t, targetsUrl(q, loc), { as });
  type Listed = {
    targets: { kind: string; id: string; name: string; shortCode: string | null }[];
    pending: number;
    more: number;
  };
  const listed = async (q: string, as: Person = ivy) => ok(await list(as, q)) as unknown as Listed;
  const namesOf = (l: Listed) => l.targets.map((x) => x.name);

  let serial = 0;
  const codedPlace = async (name: string, parent: string | null) => {
    const id = await place(db, home, name, parent);
    serial += 1;
    await own(
      db,
      `INSERT INTO public.short_ids (code, location_id, place_id) VALUES ($1, $2, $3)`,
      [`Q0000${serial}`, home.id, id],
    );
    return id;
  };
  const thingIn = async (name: string, where: { placeId?: string; containerId?: string }) =>
    (await createThing(t, ivy, home, { name, ...where })).id;
  const markPrinted = (id: string, col: 'thing_id' | 'place_id') =>
    own(db, `UPDATE public.short_ids SET printed_at = now() WHERE ${col} = $1`, [id]);

  let workshop: string;
  let crate: string;
  let innerBox: string;
  let bench: string;
  let cubes: { furniture: string; compartments: { id: string; n: number }[] };

  beforeAll(async () => {
    workshop = await codedPlace('Workshop', null);
    crate = await thingIn('Crate', { placeId: workshop });
    await thingIn('Bolts', { containerId: crate });
    innerBox = await thingIn('Inner box', { containerId: crate });
    await thingIn('Washers', { containerId: innerBox });
    await thingIn('Hammer', { placeId: workshop });
    const saw = await thingIn('Saw', { placeId: workshop });
    await markPrinted(saw, 'thing_id');
    bench = await codedPlace('Bench', workshop);
    await markPrinted(bench, 'place_id');
    await thingIn('Vise', { placeId: bench });
    const res = await call(t, `/api/v1/locations/${home.id}/places/from-template`, {
      as: ivy,
      body: {
        parentId: workshop,
        template: { builtin: 'cube_2x4' },
        name: 'Cube shelf',
        orientation: 'upright',
        code: 'KY01',
        codePattern: '{parent}-F{col:02}{row:02}',
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    const made = res.json() as { place: { id: string }; compartments: { id: string; n: number }[] };
    cubes = {
      furniture: made.place.id,
      compartments: [...made.compartments].sort((a, b) => a.n - b.n),
    };
    // Named so that A to Z is the reverse of the grid's counting order: only the counting order
    // lists them 1 to 8.
    for (const c of cubes.compartments) {
      await own(db, 'UPDATE public.places SET name = $2 WHERE id = $1', [
        c.id,
        `Slot ${String(9 - c.n).padStart(2, '0')}`,
      ]);
    }
    await thingIn('Glue', { placeId: cubes.compartments[1]?.id as string });
    await thingIn('Tape', { placeId: cubes.compartments[4]?.id as string });
  });

  it('contents_direct_unprinted_lists_what_lies_right_there_and_was_never_printed', async () => {
    const l = await listed(`place=${workshop}&depth=direct`);
    expect(namesOf(l)).toEqual(['Crate', 'Hammer']); // not Saw (printed), not what is in the crate
    expect(
      l.targets.every((x) => x.kind === 'thing' && /^[0-9A-Z]{6}$/.test(x.shortCode ?? '')),
    ).toBe(true);
    expect(l).toMatchObject({ pending: 0, more: 0 });
    // "All" brings the printed one back, in the same order.
    expect(namesOf(await listed(`place=${workshop}&which=all&depth=direct`))).toEqual([
      'Crate',
      'Hammer',
      'Saw',
    ]);
    // A container lists what it holds, directly.
    expect(namesOf(await listed(`container=${crate}&depth=direct`))).toEqual([
      'Bolts',
      'Inner box',
    ]);
  });

  it('contents_all_depth_walks_compartments_in_counting_order', async () => {
    const l = await listed(`place=${workshop}&depth=all&which=all&self=1`);
    const ids = l.targets.map((x) => x.id);
    const [c1, c2, c3, c4, c5, c6, c7, c8] = cubes.compartments.map((c) => c.id);
    const named = (id: string | undefined) => l.targets.find((x) => x.id === id)?.name;
    expect(ids.slice(0, 1)).toEqual([workshop]);
    // The workshop's things (a container, then what it holds), then the places inside it.
    expect(l.targets.slice(0, 8).map((x) => x.name)).toEqual([
      'Workshop',
      'Crate',
      'Bolts',
      'Inner box',
      'Washers',
      'Hammer',
      'Saw',
      'Bench',
    ]);
    expect(named(ids[8])).toBe('Vise'); // the bench's contents follow the bench
    // The furniture, then its compartments as the grid counts them, each followed by its things.
    expect(ids.slice(9)).toEqual([
      cubes.furniture,
      c1,
      c2,
      l.targets.find((x) => x.name === 'Glue')?.id,
      c3,
      c4,
      c5,
      l.targets.find((x) => x.name === 'Tape')?.id,
      c6,
      c7,
      c8,
    ]);
    expect(l.targets.map((x) => x.kind).filter((k) => k === 'place')).toHaveLength(11);
  });

  it('contents_all_depth_unprinted_leaves_out_what_was_printed_but_not_what_is_in_it', async () => {
    const l = await listed(`place=${workshop}&depth=all`);
    const names = namesOf(l);
    expect(names).not.toContain('Saw');
    expect(names).not.toContain('Bench'); // printed itself
    expect(names).toContain('Vise'); // but its contents are not
    expect(names).toContain('Washers');
  });

  it('contents_self_first', async () => {
    await markPrinted(workshop, 'place_id');
    try {
      // Asked for, the place's own label comes first, though it was printed and "unprinted" is on.
      expect(namesOf(await listed(`place=${workshop}&self=1&depth=direct`))).toEqual([
        'Workshop',
        'Crate',
        'Hammer',
      ]);
      expect(namesOf(await listed(`place=${workshop}&self=0&depth=direct`))).toEqual([
        'Crate',
        'Hammer',
      ]);
      expect(namesOf(await listed(`container=${crate}&self=1&depth=direct`))).toEqual([
        'Crate',
        'Bolts',
        'Inner box',
      ]);
    } finally {
      await own(db, 'UPDATE public.short_ids SET printed_at = NULL WHERE place_id = $1', [
        workshop,
      ]);
    }
  });

  it('contents_without_a_code_are_counted_not_listed', async () => {
    const bare = await thingIn('Bare', { placeId: workshop });
    await own(db, `UPDATE public.short_ids SET state = 'retired' WHERE thing_id = $1`, [bare]);
    const l = await listed(`place=${workshop}&which=all`);
    expect(namesOf(l)).not.toContain('Bare');
    expect(l.pending).toBe(1);
    await own(db, 'UPDATE public.things SET deleted_at = now() WHERE id = $1', [bare]);
    expect((await listed(`place=${workshop}&which=all`)).pending).toBe(0); // gone is not pending
  });

  it('contents_default_matches_label_everything_here_today', async () => {
    // Asked for with no depth, the listing is what "Label everything here" prints today: the
    // things below the place (the places inside it, the boxes in them) never printed, as the
    // batch builder picks them.
    const l = await listed(`place=${workshop}`);
    const ours = l.targets.filter((x) => x.kind === 'thing');
    const batch = ok(
      await call(t, '/api/v1/labels/batches', {
        as: ivy,
        body: {
          locationId: home.id,
          kind: 'things',
          unprinted: { placeId: workshop },
          stock: 'a4_24_70x37',
          dryRun: true,
        },
      }),
    ) as unknown as { labels: { targetId: string }[] };
    expect(new Set(ours.map((x) => x.id))).toEqual(new Set(batch.labels.map((x) => x.targetId)));
    expect(ours.length).toBeGreaterThan(2);
    // And the count the batch builder's summary gives.
    const summary = ok(
      await call(t, `/api/v1/labels/summary?locationId=${home.id}&placeId=${workshop}`, {
        as: ivy,
      }),
    ) as unknown as { unprinted: number };
    expect(ours).toHaveLength(summary.unprinted);
    // A listing with no depth and one with `depth=all` are the same.
    expect((await listed(`place=${workshop}&depth=all`)).targets).toEqual(l.targets);
    // Only what lies right here is for whoever asks for it.
    expect((await listed(`place=${workshop}&depth=direct`)).targets.length).toBeLessThan(
      l.targets.length,
    );
  });

  it('contents_respects_rls', async () => {
    // Not a member, a viewer, and a place or container of another location: nothing to list.
    expect((await list(otto, `place=${workshop}`)).statusCode).toBe(404);
    expect((await list(talia, `place=${workshop}`)).statusCode).toBe(403);
    expect((await list(ivy, `place=${workshop}`, second)).statusCode).toBe(404);
    expect((await list(ivy, `container=${secondThing}`)).statusCode).toBe(404);
    expect((await list(ivy, `container=${ottoThing}`)).statusCode).toBe(404);
    expect((await list(ivy, `place=${randomUUID()}`)).statusCode).toBe(404);
    // A thing in the trash is not listed, nor is anything in it.
    const gone = await thingIn('Gone', { placeId: workshop });
    expect(namesOf(await listed(`place=${workshop}`))).toContain('Gone');
    await own(db, 'UPDATE public.things SET deleted_at = now() WHERE id = $1', [gone]);
    expect(namesOf(await listed(`place=${workshop}`))).not.toContain('Gone');
    expect((await list(ivy, `container=${gone}`)).statusCode).toBe(404);
  });

  it('contents_query_names_one_root_and_known_options', async () => {
    for (const q of [
      '',
      `place=${workshop}&container=${crate}`,
      `place=nope`,
      `place=${workshop}&which=some`,
      `place=${workshop}&depth=deep`,
      `place=${workshop}&self=yes`,
      `place=${workshop}&extra=1`,
    ]) {
      expect((await list(ivy, q)).statusCode, q).toBe(400);
    }
  });

  it('a_source_names_the_contents_and_the_compartments_the_server_lists', async () => {
    ok(await put(ivy));
    // The contents of the crate (with its own label first), as the listing gives them.
    const listing = await listed(`container=${crate}&which=all&self=1`);
    const made = ok(
      await createJob(ivy, {
        source: {
          type: 'contents',
          root: { kind: 'container', id: crate },
          which: 'all',
          self: true,
        },
      }),
      202,
    );
    expect(made.total).toBe(listing.targets.length);
    await work();
    expect(idsSeen()).toEqual(listing.targets.map((x) => x.id));
    expect(idsSeen()[0]).toBe(crate);
    // The furniture's compartments in counting order, with the furniture first when asked.
    seen.length = 0;
    const shelfJob = ok(
      await createJob(ivy, {
        source: { type: 'compartments', placeId: cubes.furniture, self: true },
      }),
      202,
    );
    expect(shelfJob.total).toBe(9);
    await work();
    expect(idsSeen()).toEqual([cubes.furniture, ...cubes.compartments.map((c) => c.id)]);
    // Without it, the compartments alone; a place that is not furniture has none.
    seen.length = 0;
    ok(await createJob(ivy, { source: { type: 'compartments', placeId: cubes.furniture } }), 202);
    await work();
    expect(idsSeen()).toEqual(cubes.compartments.map((c) => c.id));
    const none = await createJob(ivy, { source: { type: 'compartments', placeId: bench } });
    expect(none.statusCode).toBe(400);
    // Another location's place, or one you cannot see: not found, no job.
    expect(
      (await createJob(otto, { source: { type: 'compartments', placeId: cubes.furniture } }))
        .statusCode,
    ).toBe(404);
    // More than 500 labels is not a job.
    const big = await codedPlace('Too many', null);
    await own(
      db,
      `INSERT INTO public.places (location_id, parent_id, name)
         SELECT $1, $2, 'Bulk ' || n FROM generate_series(1, 501) AS n`,
      [home.id, big],
    );
    const refused = await createJob(ivy, {
      source: { type: 'contents', root: { kind: 'place', id: big }, which: 'all' },
    });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().hint ?? refused.json().error).toMatch(/at most 500/);
  });

  it('a_350_label_job_is_sent_completely_after_the_minutes_budget', async () => {
    ok(await put(ivy));
    const big = await codedPlace('Big drawer', null);
    const made: string[] = [];
    for (let i = 0; i < 350; i += 25) {
      made.push(
        ...(await Promise.all(
          Array.from({ length: Math.min(25, 350 - i) }, (_, k) =>
            thingIn(`Item ${String(i + k).padStart(3, '0')}`, { placeId: big }),
          ),
        )),
      );
    }
    const key = limiterKey('label-webhook-print', home.id);
    const sentAtWait: number[] = [];
    workerOptions = {
      sleep: async () => {
        sentAtWait.push(seen.length);
        await db.pools.auth.query(
          `UPDATE auth.sign_in_failures SET window_start = now() - interval '61 seconds' WHERE key = $1`,
          [key],
        );
      },
    };
    const res = ok(await printMany(ivy, thingsOf(made)));
    expect(PRINTS_PER_MINUTE).toBe(300);
    // 300 in the first minute, then it waited for the next, and sent the other 50.
    expect(sentAtWait).toEqual([300]);
    expect(seen).toHaveLength(350);
    expect((res.results as Results).every((r) => r.status === 'sent')).toBe(true);
    expect(idsSeen()).toEqual(made); // in the order asked
    expect(seen.map((x) => (x.json.job as { index: number }).index)).toEqual(
      Array.from({ length: 350 }, (_, i) => i + 1),
    );
    expect((res.view as { status: string }).status).toBe('done');
  }, 240_000);
});

describe('print jobs: who sees them, and what the table lets anyone do', () => {
  it('only_members_of_the_location_read_a_job_and_nobody_else_changes_it', async () => {
    ok(await put(ivy));
    const created = ok(await createJob(ivy, { targets: thingsOf(things.slice(0, 1)) }), 202);
    const id = created.printJobId as string;
    expect((await jobView(louis, id)).statusCode).toBe(200); // a member
    expect((await jobView(otto, id)).statusCode).toBe(404); // a stranger
    expect((await jobView(ivy, randomUUID())).statusCode).toBe(404);
    expect((await jobView(ivy, id, second)).statusCode).toBe(404); // another location's address
    // As kept_app: a member may not change someone else's job, nor make one as someone else.
    const as = (p: Person) => ({ userId: p.userId, mfa: true });
    const changed = await withScope(db.pools.app, as(louis), (_tx, c) =>
      c.query(`UPDATE public.label_print_jobs SET status = 'done' WHERE id = $1`, [id]),
    );
    expect(changed.rowCount).toBe(0);
    await expect(
      withScope(db.pools.app, as(louis), (_tx, c) =>
        c.query(
          `INSERT INTO public.label_print_jobs (location_id, created_by, copies, total, targets)
           VALUES ($1, $2, 1, 0, '[]')`,
          [home.id, ivy.userId],
        ),
      ),
    ).rejects.toThrow();
    // A viewer may not make one; nobody deletes one; the worker (kept_system) cannot make one.
    await expect(
      withScope(db.pools.app, as(talia), (_tx, c) =>
        c.query(
          `INSERT INTO public.label_print_jobs (location_id, created_by, copies, total, targets)
           VALUES ($1, $2, 1, 0, '[]')`,
          [home.id, talia.userId],
        ),
      ),
    ).rejects.toThrow();
    await expect(
      withScope(db.pools.app, as(ivy), (_tx, c) =>
        c.query('DELETE FROM public.label_print_jobs WHERE id = $1', [id]),
      ),
    ).rejects.toThrow();
    await expect(
      withSystem(db.pools.system, (_tx, c) =>
        c.query(
          `INSERT INTO public.label_print_jobs (location_id, created_by, copies, total, targets)
           VALUES ($1, $2, 1, 0, '[]')`,
          [home.id, ivy.userId],
        ),
      ),
    ).rejects.toThrow();
    // Nothing in the row but ids and outcomes: no address, no secret, no payload.
    const row = await own<{ r: string }>(
      db,
      'SELECT row_to_json(j)::text AS r FROM public.label_print_jobs j WHERE id = $1',
      [id],
    );
    for (const leaked of [SECRET, hookUrl(), '127.0.0.1', 'ql-820nwb', 'Alpha']) {
      expect(row[0]?.r, leaked).not.toContain(leaked);
    }
  });
});
