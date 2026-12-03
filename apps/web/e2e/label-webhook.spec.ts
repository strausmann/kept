/**
 * Printing a label to the webhook, against the real server (kept#624): a receiver of the test's
 * own (a plain HTTP server on 127.0.0.1, which Kept may reach once the instance allows private
 * addresses) takes the label, and the sheet in the browser does what the design says.
 *
 * 1. A thing's Print opens the sheet; three copies arrive as one raw JSON body with `copies: 3`,
 *    the sheet closes and a toast says so.
 * 2. A place's "Print its label" does the same, for a place.
 * 3. A receiver that answers 500: the sheet stays open and says so in Kept's words, never the
 *    receiver's address; "Try again" sends the label once the receiver is back.
 * 4. "Print in browser instead" opens the batch builder for the same thing.
 * 5. Phone only: on a screen 320 px high (as with the keyboard up), the copies field and the Print
 *    button are inside the visible screen.
 * 6. Several labels (a print job on the server, one request each): a piece of furniture with four compartments
 *    sends five requests, the furniture first; three selected things send three; when the receiver
 *    refuses one the sheet says "2 of 3 printed" and sending the unprinted again sends exactly one.
 * 7. "Send as test" marks the request as a test and marks nothing printed.
 *
 *   KEPT_E2E_INSTANCES=labelWebhook pnpm --filter @kept/web exec playwright test label-webhook.spec.ts
 *
 * Each project (phone, desktop) makes a location of its own, so the two never share a webhook.
 * Names are invented.
 */
import { existsSync, mkdirSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { type Browser, type BrowserContext, expect, type Page, test } from '@playwright/test';
import { INSTANCES, stateDirOf, urlOf } from './instances';

const INSTANCE = INSTANCES.labelWebhook;
const BASE = urlOf(INSTANCE);
const PASSWORD = 'kept-seed-password';
const ADMIN = 'ibrahim@kept.test';

test.use({ baseURL: BASE });
test.describe.configure({ mode: 'serial' });

// ---------------------------------------------------------------------------------------------
// The receiver: records every body it is sent, answers 200 or, when told, 500.

type Received = { raw: string; headers: http.IncomingHttpHeaders };

function receiver() {
  const got: Received[] = [];
  let status = 200;
  /** When set, the status of the nth request of the test (from 1) instead of `status`. */
  let statusFor: ((n: number) => number) | null = null;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      got.push({ raw: Buffer.concat(chunks).toString('utf8'), headers: req.headers });
      res.statusCode = statusFor ? statusFor(got.length) : status;
      res.setHeader('content-type', 'text/plain');
      res.end(res.statusCode === 200 ? 'ok' : 'receiver-private-failure-text');
    });
  });
  return {
    got,
    answer: (code: number) => {
      status = code;
      statusFor = null;
    },
    answerEach: (fn: (n: number) => number) => {
      statusFor = fn;
    },
    start: () =>
      new Promise<number>((resolve) =>
        server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)),
      ),
    stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

// ---------------------------------------------------------------------------------------------
// Sessions: one sign-in per run, reused.

const stateDir = path.join(stateDirOf(INSTANCE), 'sessions');

async function storageFor(browser: Browser, login: string): Promise<string> {
  const file = path.join(stateDir, `${login}.json`);
  if (existsSync(file)) return file;
  mkdirSync(stateDir, { recursive: true });
  const ctx = await browser.newContext({ baseURL: BASE });
  const page = await ctx.newPage();
  await page.goto('/signin');
  await page.getByLabel('Email or username', { exact: true }).fill(login);
  await page.getByLabel('Password', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(/\/$/);
  await ctx.storageState({ path: file });
  await ctx.close();
  return file;
}

async function person(browser: Browser): Promise<{ context: BrowserContext; page: Page }> {
  const use = test.info().project.use;
  const context = await browser.newContext({
    baseURL: BASE,
    storageState: await storageFor(browser, ADMIN),
    viewport: use.viewport ?? { width: 1280, height: 800 },
    isMobile: use.isMobile ?? false,
    hasTouch: use.hasTouch ?? false,
    timezoneId: 'Africa/Cairo',
    locale: 'en-GB',
  });
  return { context, page: await context.newPage() };
}

const send = async (page: Page, method: string, url: string, data?: unknown) => {
  const res = await page.request.fetch(url, {
    method,
    ...(data === undefined ? {} : { data }),
    headers: { origin: BASE },
  });
  expect(res.ok(), `${method} ${url}: ${await res.text()}`).toBe(true);
  const text = await res.text();
  return (text ? JSON.parse(text) : {}) as Record<string, unknown>;
};

/** The label's short code, once the server has made it (a new thing's takes a moment). */
async function codeOf(page: Page, kind: 'things' | 'places', id: string): Promise<string> {
  let code = '';
  await expect
    .poll(
      async () => {
        const body = (await (await page.request.get(`/api/v1/${kind}/${id}`)).json()) as {
          shortCode?: string | null;
        };
        code = body.shortCode ?? '';
        return code;
      },
      { timeout: 20_000 },
    )
    .not.toBe('');
  return code;
}

// ---------------------------------------------------------------------------------------------

/** A picture of the page for a person to look at, when KEPT_E2E_SHOTS names a folder. */
async function shot(page: Page, name: string) {
  const dir = process.env.KEPT_E2E_SHOTS;
  if (dir)
    await page.screenshot({ path: path.join(dir, `${test.info().project.name}-${name}.png`) });
}

const rx = receiver();
let loc = '';
let thing = { id: '', name: '', code: '' };
let place = { id: '', name: '', code: '' };

test.beforeAll(async ({ browser }) => {
  const port = await rx.start();
  const { context, page } = await person(browser);
  const tag = `${test.info().project.name} ${Date.now() % 100000}`;
  // The receiver is on this machine: the instance has to allow a private address.
  await send(page, 'PUT', '/api/v1/admin/settings', { ssrfAllowPrivate: true });
  const made = await send(page, 'POST', '/api/v1/locations', {
    name: `Print ${tag}`,
    kind: 'home',
    preset: 'essentials',
    timezone: 'Africa/Cairo',
    currency: 'EGP',
    rooms: [],
  });
  loc = made.id as string;
  await send(page, 'POST', `/api/v1/locations/${loc}/modules`, { module: 'labels', enabled: true });
  const room = await send(page, 'POST', `/api/v1/locations/${loc}/places`, {
    name: `Workshop ${tag}`,
    kindKey: 'zone',
  });
  place = { id: room.id as string, name: `Workshop ${tag}`, code: '' };
  const t = await send(page, 'POST', '/api/v1/things', {
    locationId: loc,
    placeId: place.id,
    name: `Cordless drill ${tag}`,
  });
  thing = { id: t.id as string, name: `Cordless drill ${tag}`, code: '' };
  thing.code = await codeOf(page, 'things', thing.id);
  // A place gets its code when it is first labelled; ask for it the way the page does.
  await send(page, 'POST', `/api/v1/places/${place.id}/label`);
  place.code = await codeOf(page, 'places', place.id);
  await send(page, 'PUT', `/api/v1/locations/${loc}/label-webhook`, {
    url: `http://127.0.0.1:${port}/print`,
    params: { printer: 'bench' },
  });
  await context.close();
});

test.afterAll(async () => {
  await rx.stop();
});

test.beforeEach(() => {
  rx.got.length = 0;
  rx.answer(200);
});

/** Print on the thing's page: the Label card from md up, the Label sheet from the menu on a phone. */
async function openThingPrint(page: Page) {
  await page.goto(`/t/${thing.id}`);
  await expect(page.getByRole('heading', { name: thing.name }).first()).toBeVisible();
  if (test.info().project.name === 'phone') {
    await page.getByRole('button', { name: 'Actions' }).click();
    await page.getByRole('menuitem', { name: /^Label/ }).click();
    const sheet = page.getByRole('dialog', { name: 'Label' });
    await sheet.getByRole('button', { name: 'Print', exact: true }).click();
  } else {
    await page.getByRole('button', { name: 'Print', exact: true }).click();
  }
  const dialog = page.getByRole('dialog', { name: 'Print label' });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function openPlacePrint(page: Page) {
  await page.goto(`/p/${place.id}`);
  await expect(page.getByRole('heading', { name: place.name }).first()).toBeVisible();
  await page.getByRole('button', { name: /^Print its label/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Print label' });
  await expect(dialog).toBeVisible();
  return dialog;
}

test('a thing: three copies reach the receiver as one label, the sheet closes and says so', async ({
  browser,
}) => {
  const { context, page } = await person(browser);
  const dialog = await openThingPrint(page);
  // Not printed yet: the quiet code. Printed: the amber tape (IdChip's two variants).
  const chip = (variant: 'quiet' | 'tape') =>
    page.locator(`[data-variant="${variant}"][aria-label="${thing.code}"]`);
  await expect(chip('quiet').first()).toBeAttached();
  await expect(dialog.getByText(thing.name)).toBeVisible();
  await expect(dialog.getByRole('textbox', { name: 'Copies' })).toHaveValue('1');
  // The sheet has settled: its entrance animation is over.
  await page.evaluate(() =>
    Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))),
  );
  await shot(page, 'open');
  await dialog.getByRole('button', { name: /^More/ }).click();
  await dialog.getByRole('button', { name: /^More/ }).click();
  await dialog.getByRole('button', { name: 'Print', exact: true }).click();
  await expect(page.getByText('3 labels sent to the printer')).toBeVisible();
  await expect(dialog).toBeHidden();
  // Kept holds it as printed now: the thing says so, and so does the page.
  await expect
    .poll(
      async () =>
        (
          (await (await page.request.get(`/api/v1/things/${thing.id}`)).json()) as {
            labelPrinted: boolean;
          }
        ).labelPrinted,
    )
    .toBe(true);
  await expect(chip('tape').first()).toBeAttached();

  expect(rx.got).toHaveLength(1);
  const body = JSON.parse(rx.got[0]?.raw ?? '{}') as Record<string, unknown>;
  expect(body).toMatchObject({
    event: 'label.print',
    kind: 'thing',
    id: thing.id,
    short_code: thing.code,
    name: thing.name,
    copies: 3,
    params: { printer: 'bench' },
  });
  await context.close();
});

test('a place: "Print its label" sends the place', async ({ browser }) => {
  const { context, page } = await person(browser);
  const dialog = await openPlacePrint(page);
  await expect(dialog.getByText(place.name)).toBeVisible();
  await dialog.getByRole('button', { name: 'Print', exact: true }).click();
  await expect(page.getByText('1 label sent to the printer')).toBeVisible();
  await expect
    .poll(
      async () =>
        (
          (await (await page.request.get(`/api/v1/places/${place.id}`)).json()) as {
            labelPrinted: boolean;
          }
        ).labelPrinted,
    )
    .toBe(true);
  await expect(
    page.locator(`[data-variant="tape"][aria-label="${place.code}"]`).first(),
  ).toBeAttached();
  expect(rx.got).toHaveLength(1);
  expect(JSON.parse(rx.got[0]?.raw ?? '{}')).toMatchObject({
    event: 'label.print',
    kind: 'place',
    id: place.id,
    short_code: place.code,
    copies: 1,
  });
  await context.close();
});

test('a receiver that refuses: the sheet stays open and says so, never the address; Try again works', async ({
  browser,
}) => {
  const { context, page } = await person(browser);
  const dialog = await openThingPrint(page);
  rx.answer(500);
  await dialog.getByRole('button', { name: 'Print', exact: true }).click();
  const alert = dialog.getByRole('alert');
  await expect(alert).toContainText("The printer didn't take the label");
  await expect(alert).toContainText('answered 500');
  await expect(dialog).toBeVisible();
  await shot(page, 'error');
  const shown = (await dialog.textContent()) ?? '';
  expect(shown).not.toContain('127.0.0.1');
  expect(shown).not.toContain('receiver-private-failure-text');

  rx.answer(200);
  await dialog.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByText('1 label sent to the printer')).toBeVisible();
  await expect(dialog).toBeHidden();
  expect(rx.got.map((g) => JSON.parse(g.raw).copies)).toEqual([1, 1]);
  await context.close();
});

test('"Print in browser instead" opens the batch builder for the same thing', async ({
  browser,
}) => {
  const { context, page } = await person(browser);
  const dialog = await openThingPrint(page);
  await dialog.getByRole('button', { name: 'Print in browser instead' }).click();
  await expect(page).toHaveURL(new RegExp(`/labels\\?.*things=${thing.id}`));
  expect(rx.got).toHaveLength(0);
  await context.close();
});

test('with the screen as short as one with the keyboard open, copies and Print stay reachable', async ({
  browser,
}) => {
  test.skip(test.info().project.name !== 'phone', 'a phone matter');
  const { context, page } = await person(browser);
  const dialog = await openThingPrint(page);
  await page.setViewportSize({ width: 375, height: 320 });
  const copies = dialog.getByRole('textbox', { name: 'Copies' });
  await copies.focus();
  const print = dialog.getByRole('button', { name: 'Print', exact: true });
  for (const el of [copies, print]) {
    await el.scrollIntoViewIfNeeded();
    const box = await el.boundingBox();
    expect(box).not.toBeNull();
    expect((box?.y ?? -1) >= 0).toBe(true);
    expect((box?.y ?? 0) + (box?.height ?? 0) <= 320).toBe(true);
  }
  await expect(dialog.getByRole('button', { name: /^More/ })).toBeVisible();
  await shot(page, 'short');
  await context.close();
});

// ---------------------------------------------------------------------------------------------
// Several labels.

/** What the receiver got, parsed. */
type Sent = Record<string, unknown> & {
  id: string;
  details: { compartment_of: { name: string } | null };
  job: { id: string; index: number; total: number };
};
const bodies = () => rx.got.map((g) => JSON.parse(g.raw) as Sent);

test('furniture with four compartments: five requests, the furniture first, as one job', async ({
  browser,
}) => {
  const { context, page } = await person(browser);
  const tag = `${test.info().project.name} ${Date.now() % 100000}`;
  const made = (await send(page, 'POST', `/api/v1/locations/${loc}/places/from-template`, {
    parentId: place.id,
    template: { builtin: 'cube_2x2' },
    name: `Cube shelf ${tag}`,
    orientation: 'upright',
    code: `E2${Date.now() % 100}`,
  })) as { place: { id: string }; compartments: { id: string; n: number }[] };
  const furniture = made.place.id;
  const counted = [...made.compartments].sort((a, b) => a.n - b.n).map((c) => c.id);
  expect(counted).toHaveLength(4);

  await page.goto(`/p/${furniture}`);
  await expect(page.getByRole('heading', { name: `Cube shelf ${tag}` }).first()).toBeVisible();
  await page.getByRole('button', { name: 'Print their labels' }).click();
  const dialog = page.getByRole('dialog', { name: 'Print their labels' });
  await expect(dialog.getByText('5 labels')).toBeVisible();
  await page.evaluate(() =>
    Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))),
  );
  await shot(page, 'furniture');
  await dialog.getByRole('button', { name: 'Print', exact: true }).click();
  await expect(page.getByText('5 labels sent to the printer')).toBeVisible({ timeout: JOB_DONE });

  const sent = bodies();
  expect(sent).toHaveLength(5);
  expect(sent.map((b) => b.id)).toEqual([furniture, ...counted]); // the furniture, then as counted
  expect(sent[0]?.details.compartment_of).toBeNull();
  for (const b of sent.slice(1)) {
    expect(b.details.compartment_of).toMatchObject({ name: `Cube shelf ${tag}` });
  }
  expect(sent.map((b) => [b.job.index, b.job.total])).toEqual([
    [1, 5],
    [2, 5],
    [3, 5],
    [4, 5],
    [5, 5],
  ]);
  expect(new Set(sent.map((b) => b.job.id)).size).toBe(1);
  expect(sent.every((b) => b.test === false)).toBe(true);
  await context.close();
});

/** A print job is worked off behind the request: the sheet follows it, once a second. */
const JOB_DONE = 30_000;

/** Three things in the place, by name, each with its code. */
async function threeThings(page: Page) {
  const tag = `${test.info().project.name} ${Date.now() % 100000}`;
  const names = [`Bolts ${tag}`, `Nuts ${tag}`, `Washers ${tag}`];
  const ids: string[] = [];
  for (const name of names) {
    const t = await send(page, 'POST', '/api/v1/things', {
      locationId: loc,
      placeId: place.id,
      name,
    });
    ids.push(t.id as string);
    await codeOf(page, 'things', t.id as string);
  }
  return { names, ids };
}

async function selectAndPrint(page: Page, names: string[]) {
  await page.goto(`/p/${place.id}`);
  await expect(page.getByRole('heading', { name: place.name }).first()).toBeVisible();
  await page.getByRole('button', { name: 'Select', exact: true }).click();
  for (const name of names) await page.getByRole('checkbox', { name: `Select ${name}` }).check();
  await page
    .getByRole('toolbar', { name: 'Selection' })
    .getByRole('button', { name: 'Print labels' })
    .click();
  const dialog = page.getByRole('dialog', { name: 'Print labels' });
  await expect(dialog).toBeVisible();
  return dialog;
}

test('three selected things: three requests, one each', async ({ browser }) => {
  const { context, page } = await person(browser);
  const { names, ids } = await threeThings(page);
  const dialog = await selectAndPrint(page, names);
  await expect(dialog.getByText('3 labels')).toBeVisible();
  await dialog.getByRole('button', { name: 'Print', exact: true }).click();
  await expect(page.getByText('3 labels sent to the printer')).toBeVisible({ timeout: JOB_DONE });
  const sent = bodies();
  expect(sent).toHaveLength(3);
  expect(new Set(sent.map((b) => b.id))).toEqual(new Set(ids));
  expect(sent.every((b) => b.kind === 'thing' && b.job.total === 3)).toBe(true);
  await context.close();
});

test('a receiver that refuses one of three: "2 of 3 printed", and sending again sends exactly one', async ({
  browser,
}) => {
  const { context, page } = await person(browser);
  const { names } = await threeThings(page);
  const dialog = await selectAndPrint(page, names);
  rx.answerEach((n) => (n === 2 ? 500 : 200));
  await dialog.getByRole('button', { name: 'Print', exact: true }).click();
  const result = dialog.getByTestId('print-result');
  await expect(result.getByText('2 of 3 printed')).toBeVisible({ timeout: JOB_DONE });
  await expect(result).toContainText('answered 500');
  await shot(page, 'two-of-three');
  const shown = (await dialog.textContent()) ?? '';
  expect(shown).not.toContain('127.0.0.1');
  expect(shown).not.toContain('receiver-private-failure-text');
  expect(rx.got).toHaveLength(3);
  const refused = bodies()[1]?.id;

  rx.answer(200);
  await dialog.getByRole('button', { name: 'Send the unprinted again' }).click();
  await expect(page.getByText('1 label sent to the printer')).toBeVisible({ timeout: JOB_DONE });
  expect(rx.got).toHaveLength(4);
  expect(bodies()[3]?.id).toBe(refused);
  // A new job of its own, one label long.
  expect(bodies()[3]?.job).toMatchObject({ index: 1, total: 1 });
  expect(bodies()[3]?.job.id).not.toBe(bodies()[0]?.job.id);
  await context.close();
});

test('"Send as test": the request is marked as a test and nothing is marked printed', async ({
  browser,
}) => {
  const { context, page } = await person(browser);
  const { names, ids } = await threeThings(page);
  const dialog = await selectAndPrint(page, names.slice(0, 2));
  await dialog.getByText('Send as test', { exact: true }).click();
  await dialog.getByRole('button', { name: 'Print', exact: true }).click();
  await expect(page.getByText('2 test labels sent to the printer')).toBeVisible({
    timeout: JOB_DONE,
  });
  const sent = bodies();
  expect(sent).toHaveLength(2);
  expect(sent.every((b) => b.test === true)).toBe(true);
  expect(rx.got.every((g) => g.headers['kept-test'] === 'true')).toBe(true);
  for (const id of ids.slice(0, 2)) {
    const t = (await (await page.request.get(`/api/v1/things/${id}`)).json()) as {
      labelPrinted: boolean;
    };
    expect(t.labelPrinted).toBe(false);
  }
  await context.close();
});
