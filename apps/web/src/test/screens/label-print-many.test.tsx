/**
 * Printing several labels to the webhook (kept#624): with a webhook set up, the places that print
 * more than one label ask it first. A selection in a list ("Print labels"), a piece of furniture
 * and its compartments ("Print their labels"), and the contents of a place or a box ("Label
 * everything here") open one sheet that says how many labels, queues them as one print job on the
 * server (which sends them one after another), shows how far it is, and when some were not taken
 * says which and sends exactly those again. Nothing changes
 * without a webhook; "Print in browser instead" hands the same list to the batch builder.
 */
import { cellsOf } from '@kept/shared';
import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StoredPlace } from '@/api/inventory/mock/db';
import { INV_IDS } from '@/api/inventory/mock/fixtures';
import { inventoryPaths } from '@/api/inventory/paths';
import {
  failLabelTargets,
  holdLabelJobs,
  labelJobs,
  labelPrintJobIds,
  labelsSent,
  seedLabelWebhook,
  workLabelJob,
} from '@/api/label-webhook/mock';
import { labelWebhookPaths } from '@/api/label-webhook/paths';
import { IDS, type MockState, ownerScenario } from '@/api/mock/fixtures';
import { err } from '@/api/mock/kit';
import { findHeading, pathOf, renderApp } from '@/test/app';

vi.setConfig({ testTimeout: 30_000 });

const T = INV_IDS.thing;
const P = INV_IDS.place;
const MANY = labelWebhookPaths.printMany(IDS.home);
const ONE = labelWebhookPaths.print(IDS.home);
const TARGETS = labelWebhookPaths.targets(IDS.home);

afterEach(() => vi.restoreAllMocks());

function withWebhook(role?: 'viewer' | 'member'): MockState {
  const state = ownerScenario();
  seedLabelWebhook(state, IDS.home);
  const home = state.locations.find((l) => l.id === IDS.home);
  if (role && home) home.role = role;
  return state;
}

type User = Awaited<ReturnType<typeof renderApp>>['user'];

/** Home's list with two things selected, up to "Print labels" pressed. */
async function selectTwoAndPrint(user: User) {
  await screen.findByRole('list', { name: 'Contents of Home' });
  await user.click(screen.getByRole('button', { name: 'Select' }));
  await user.click(screen.getByRole('checkbox', { name: 'Select Galaxy S23' }));
  await user.click(screen.getByRole('checkbox', { name: 'Select Samsung TV, 55″' }));
  const bar = screen.getByRole('toolbar', { name: 'Selection' });
  await user.click(within(bar).getByRole('button', { name: 'Print labels' }));
  return screen.findByRole('dialog', { name: 'Print labels' });
}

/** A 2 × 4 cube shelf in the office: the furniture and its eight compartments, all with codes. */
function withShelf() {
  const state = withWebhook();
  const office = state.inventory.places.find((x) => x.id === P.office) as StoredPlace;
  const blank = (over: Partial<StoredPlace>): StoredPlace => ({
    id: '',
    locationId: office.locationId,
    parentId: office.id,
    name: '',
    kindKey: 'cube',
    icon: null,
    isUnplaced: false,
    shortCode: null,
    fields: [],
    custom: {},
    secrets: [],
    rowVersion: 1,
    sort: 0,
    deletedAt: null,
    trashBatchId: null,
    deletedBy: null,
    ...over,
  });
  const id = '01970000-0000-7000-8000-00000000f001';
  const cell = (n: number) => `01970000-0000-7000-8000-00000000f1${String(n).padStart(2, '0')}`;
  state.inventory.places.push(
    blank({
      id,
      name: 'Cube shelf 01',
      kindKey: 'furniture',
      shortCode: 'F8R2NT',
      childOrder: 'custom',
      layout: {
        kind: 'grid',
        across: 2,
        up: 4,
        orientation: 'upright',
        compartmentName: 'Cube {n}',
        codePattern: '{parent}-F{col:02}{row:02}',
      },
      ownCodes: ['KX01'],
    }),
    // Stored in the opposite order: only sorting by number counts them right.
    ...[...cellsOf({ kind: 'grid', across: 2, up: 4 })].reverse().map((c) =>
      blank({
        id: cell(c.n),
        parentId: id,
        name: `Cube ${c.n}`,
        sort: c.n - 1,
        shortCode: `C4B9X${c.n}`,
        cell: { row: c.row, col: c.col, n: c.n },
        ownCodes: [`KX01-F0${c.col}0${c.row}`],
      }),
    ),
  );
  return { state, id, cell };
}

describe('a selection in a list', () => {
  it('opens the sheet with the count, sends one print-many, thanks, and ends the selection', async () => {
    const state = withWebhook();
    const { user, mock } = await renderApp(`/loc/${IDS.home}`, { state });
    const dialog = await selectTwoAndPrint(user);
    expect(within(dialog).getByText('2 labels')).toBeInTheDocument();
    expect(within(dialog).getByText(/Galaxy S23/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Print' }));
    expect(await screen.findByText('2 labels sent to the printer')).toBeInTheDocument();
    expect(mock.calls.filter((c) => c.method === 'POST' && c.path === MANY)).toHaveLength(1);
    expect(mock.lastCall('POST', MANY)?.body).toEqual({
      targets: [
        { kind: 'thing', id: T.phone },
        { kind: 'thing', id: T.tv },
      ],
      copies: 1,
    });
    expect(mock.lastCall('POST', ONE)).toBeUndefined();
    expect(labelsSent(state).map((x) => x.body.target.id)).toEqual([T.phone, T.tv]);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Print labels' })).toBeNull());
    // The selection is done.
    expect(screen.queryByRole('checkbox', { name: 'Select Galaxy S23' })).toBeNull();
  });

  it('one selected thing goes to the webhook too, as a list of one', async () => {
    const state = withWebhook();
    const { user, mock } = await renderApp(`/loc/${IDS.home}`, { state });
    await screen.findByRole('list', { name: 'Contents of Home' });
    await user.click(screen.getByRole('button', { name: 'Select' }));
    await user.click(screen.getByRole('checkbox', { name: 'Select Galaxy S23' }));
    await user.click(
      within(screen.getByRole('toolbar', { name: 'Selection' })).getByRole('button', {
        name: 'Print labels',
      }),
    );
    const dialog = await screen.findByRole('dialog', { name: 'Print labels' });
    expect(within(dialog).getByText('1 label')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Print' }));
    expect(await screen.findByText('1 label sent to the printer')).toBeInTheDocument();
    expect(mock.lastCall('POST', MANY)?.body).toMatchObject({
      targets: [{ kind: 'thing', id: T.phone }],
    });
  });

  it('says "2 of 3 printed", lists the one that was not, and sends exactly that one again', async () => {
    const state = withWebhook();
    // Three selected, the receiver refuses one.
    const { user, mock } = await renderApp(`/loc/${IDS.home}`, { state });
    await screen.findByRole('list', { name: 'Contents of Home' });
    failLabelTargets(state, [T.tv], 'http_500');
    await user.click(screen.getByRole('button', { name: 'Select' }));
    for (const name of ['Galaxy S23', 'Samsung TV, 55″', 'HDMI cable, 2 m'])
      await user.click(screen.getByRole('checkbox', { name: `Select ${name}` }));
    await user.click(
      within(screen.getByRole('toolbar', { name: 'Selection' })).getByRole('button', {
        name: 'Print labels',
      }),
    );
    const dialog = await screen.findByRole('dialog', { name: 'Print labels' });
    await user.click(within(dialog).getByRole('button', { name: 'Print' }));
    const result = await within(dialog).findByTestId('print-result');
    expect(within(result).getByText('2 of 3 printed')).toBeInTheDocument();
    expect(within(result).getByText('Samsung TV, 55″')).toBeInTheDocument();
    expect(result).toHaveTextContent('The receiver answered 500 and refused the label.');
    expect(within(result).queryByText('Galaxy S23')).toBeNull();
    // Nothing toasted: not everything went. The two that did are printed, the one that did not is not.
    expect(screen.queryByText(/labels? sent to the printer/)).toBeNull();
    const tv = () => state.inventory.things.find((x) => x.id === T.tv);
    // Again: the receiver is back, and only the one that was not taken goes.
    failLabelTargets(state, [T.tv], null);
    await user.click(within(dialog).getByRole('button', { name: 'Send the unprinted again' }));
    expect(await screen.findByText('1 label sent to the printer')).toBeInTheDocument();
    const posts = mock.calls.filter((c) => c.method === 'POST' && c.path === MANY);
    expect(posts).toHaveLength(2);
    expect(posts[1]?.body).toMatchObject({ targets: [{ kind: 'thing', id: T.tv }] });
    // A new key for the new request.
    expect(posts[1]?.headers['idempotency-key']).not.toBe(posts[0]?.headers['idempotency-key']);
    expect(tv()?.labelPrinted).toBe(true);
    // Two jobs at the receiver: the first of two labels, the second of one.
    expect(labelJobs(state).map((j) => j.labels.length)).toEqual([2, 1]);
  });

  it('sends nothing but a test when "Send as test" is on, and marks nothing printed', async () => {
    const state = withWebhook();
    for (const t of state.inventory.things) t.labelPrinted = false;
    const { user, mock } = await renderApp(`/loc/${IDS.home}`, { state });
    const dialog = await selectTwoAndPrint(user);
    await user.click(within(dialog).getByRole('switch', { name: 'Send as test' }));
    expect(
      within(dialog).getByText(
        'The printer gets it marked as a test. Nothing is marked as printed.',
      ),
    ).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Print' }));
    expect(await screen.findByText('2 test labels sent to the printer')).toBeInTheDocument();
    expect(mock.lastCall('POST', MANY)?.body).toMatchObject({ test: true, copies: 1 });
    for (const id of [T.phone, T.tv])
      expect(state.inventory.things.find((x) => x.id === id)?.labelPrinted).toBe(false);
  });

  it('sends the copies for every label', async () => {
    const state = withWebhook();
    const { user, mock } = await renderApp(`/loc/${IDS.home}`, { state });
    const dialog = await selectTwoAndPrint(user);
    await user.click(within(dialog).getByRole('button', { name: /^More/ }));
    await user.click(within(dialog).getByRole('button', { name: 'Print' }));
    await screen.findByText('2 labels sent to the printer');
    expect(mock.lastCall('POST', MANY)?.body).toMatchObject({ copies: 2 });
  });

  it('Print in browser instead opens the batch builder with the same things', async () => {
    const { user, router, mock } = await renderApp(`/loc/${IDS.home}`, { state: withWebhook() });
    const dialog = await selectTwoAndPrint(user);
    await user.click(within(dialog).getByRole('button', { name: 'Print in browser instead' }));
    await waitFor(() => expect(pathOf(router)).toBe('/labels'));
    expect(router.state.location.search).toMatchObject({
      loc: IDS.home,
      things: `${T.phone},${T.tv}`,
    });
    expect(mock.lastCall('POST', MANY)).toBeUndefined();
  });

  it('without a webhook "Print labels" is the batch builder, as before', async () => {
    const { user, router, mock } = await renderApp(`/loc/${IDS.home}`);
    await screen.findByRole('list', { name: 'Contents of Home' });
    await user.click(screen.getByRole('button', { name: 'Select' }));
    await user.click(screen.getByRole('checkbox', { name: 'Select Galaxy S23' }));
    await user.click(
      within(screen.getByRole('toolbar', { name: 'Selection' })).getByRole('button', {
        name: 'Print labels',
      }),
    );
    await waitFor(() => expect(pathOf(router)).toBe('/labels'));
    expect(router.state.location.search).toMatchObject({ loc: IDS.home, things: T.phone });
    expect(screen.queryByRole('dialog', { name: 'Print labels' })).toBeNull();
    expect(mock.lastCall('POST', MANY)).toBeUndefined();
  });

  it('a call that does not fit the minute says so and keeps the sheet open to try again', async () => {
    const state = withWebhook();
    const { user } = await renderApp(`/loc/${IDS.home}`, {
      state,
      setup: (mock) =>
        mock.on('POST', MANY, () =>
          err(429, 'rate_limited', 'Too many labels this minute.', 'Try again in a moment.'),
        ),
    });
    const dialog = await selectTwoAndPrint(user);
    await user.click(within(dialog).getByRole('button', { name: 'Print' }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent("The labels weren't sent");
    expect(within(dialog).getByRole('button', { name: 'Try again' })).toBeEnabled();
  });
});

describe('a piece of furniture and its compartments', () => {
  it('compartments_print_includes_the_furniture_first_then_compartments_in_counting_order', async () => {
    const { state, id, cell } = withShelf();
    const { user, mock } = await renderApp(`/p/${id}`, { state });
    await findHeading('Cube shelf 01');
    await user.click(await screen.findByRole('button', { name: 'Print their labels' }));
    const dialog = await screen.findByRole('dialog', { name: 'Print their labels' });
    expect(
      within(dialog).getByRole('switch', { name: /^With the label of .*Cube shelf 01/ }),
    ).toBeChecked();
    expect(within(dialog).getByText('9 labels')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Print' }));
    expect(await screen.findByText('9 labels sent to the printer')).toBeInTheDocument();
    expect(mock.lastCall('POST', MANY)?.body).toEqual({
      targets: [
        { kind: 'place', id },
        ...Array.from({ length: 8 }, (_, i) => ({ kind: 'place', id: cell(i + 1) })),
      ],
      copies: 1,
    });
  });

  it('compartments_are_counted_in_order_even_when_the_server_lists_them_unsorted', async () => {
    const { state, id, cell } = withShelf();
    const { user, mock } = await renderApp(`/p/${id}`, {
      state,
      setup: (m) => {
        // The server's list of compartments is not promised to come in counting order.
        const base = m.fetch;
        m.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const res = await base(input, init);
          if (String(input) !== inventoryPaths.place(id)) return res;
          const body = (await res.json()) as {
            furniture: { compartments: { id: string; n: number }[] };
          };
          body.furniture.compartments = [...body.furniture.compartments].sort(
            (a, b) => ((a.n * 5) % 8) - ((b.n * 5) % 8),
          );
          return new Response(JSON.stringify(body), {
            status: res.status,
            headers: { 'content-type': 'application/json' },
          });
        }) as typeof fetch;
      },
    });
    await findHeading('Cube shelf 01');
    await user.click(await screen.findByRole('button', { name: 'Print their labels' }));
    const dialog = await screen.findByRole('dialog', { name: 'Print their labels' });
    await user.click(within(dialog).getByRole('button', { name: 'Print' }));
    await screen.findByText('9 labels sent to the printer');
    const sent = (mock.lastCall('POST', MANY)?.body as { targets: { id: string }[] }).targets;
    expect(sent.map((x) => x.id)).toEqual([
      id,
      ...Array.from({ length: 8 }, (_, i) => cell(i + 1)),
    ]);
  });

  it('furniture_switch_off_prints_only_compartments', async () => {
    const { state, id, cell } = withShelf();
    const { user, mock } = await renderApp(`/p/${id}`, { state });
    await findHeading('Cube shelf 01');
    await user.click(await screen.findByRole('button', { name: 'Print their labels' }));
    const dialog = await screen.findByRole('dialog', { name: 'Print their labels' });
    await user.click(
      within(dialog).getByRole('switch', { name: /^With the label of .*Cube shelf 01/ }),
    );
    expect(within(dialog).getByText('8 labels')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Print' }));
    await screen.findByText('8 labels sent to the printer');
    const targets =
      (mock.lastCall('POST', MANY)?.body as { targets: { id: string }[] } | undefined)?.targets ??
      [];
    expect(targets.map((x) => x.id)).toEqual(Array.from({ length: 8 }, (_, i) => cell(i + 1)));
  });

  it('the browser way gets the same order, furniture included or not', async () => {
    const { state, id, cell } = withShelf();
    const { user, router } = await renderApp(`/p/${id}`, { state });
    await findHeading('Cube shelf 01');
    await user.click(await screen.findByRole('button', { name: 'Print their labels' }));
    const dialog = await screen.findByRole('dialog', { name: 'Print their labels' });
    await user.click(within(dialog).getByRole('button', { name: 'Print in browser instead' }));
    await waitFor(() => expect(pathOf(router)).toBe('/labels'));
    expect(router.state.location.search).toMatchObject({
      loc: IDS.home,
      places: [id, ...Array.from({ length: 8 }, (_, i) => cell(i + 1))].join(','),
    });
  });

  it('without a webhook "Print their labels" is a link to the builder: the furniture first, then its compartments', async () => {
    const { state, id, cell } = withShelf();
    const plain = ownerScenario();
    plain.inventory = state.inventory;
    const { user, router } = await renderApp(`/p/${id}`, { state: plain });
    await findHeading('Cube shelf 01');
    const link = await screen.findByRole('link', { name: 'Print their labels' });
    await user.click(link);
    await waitFor(() => expect(pathOf(router)).toBe('/labels'));
    expect(String(router.state.location.search.places).split(',')).toEqual([
      id,
      ...Array.from({ length: 8 }, (_, i) => cell(i + 1)),
    ]);
  });
});

describe('the contents of a place or a box', () => {
  /** The cable box and its cable were never printed. */
  const unprinted = () => {
    const state = withWebhook();
    for (const t of state.inventory.things)
      if (t.id === T.cableBox || t.id === T.hdmiCable) t.labelPrinted = false;
    return state;
  };

  const open = async (user: User) => {
    await findHeading('Desk drawer');
    await user.click(await screen.findByRole('button', { name: /^Label everything here/ }));
    return screen.findByRole('dialog', { name: 'Label everything here' });
  };

  const lastQuery = (mock: Awaited<ReturnType<typeof renderApp>>['mock']) => {
    const call = [...mock.calls].reverse().find((c) => c.method === 'GET' && c.path === TARGETS);
    return Object.fromEntries(new URLSearchParams(call?.search ?? ''));
  };

  it('contents_default_matches_label_everything_here_today: everything inside, never printed', async () => {
    const state = unprinted();
    const { user, mock } = await renderApp(`/p/${P.deskDrawer}`, { state });
    const dialog = await open(user);
    // The defaults are what "Label everything here" has always printed: the whole tree, what was
    // never printed, without the drawer's own label.
    expect(await within(dialog).findByText('2 labels')).toBeInTheDocument();
    expect(lastQuery(mock)).toEqual({
      place: P.deskDrawer,
      which: 'unprinted',
      depth: 'all',
      self: '0',
    });
    expect(within(dialog).getByRole('radio', { name: 'Everything inside' })).toBeChecked();
    await user.click(within(dialog).getByRole('button', { name: 'Print' }));
    expect(await screen.findByText('2 labels sent to the printer')).toBeInTheDocument();
    // The server lists what it prints: the request names the source, not the labels.
    expect(mock.lastCall('POST', MANY)?.body).toEqual({
      source: {
        type: 'contents',
        root: { kind: 'place', id: P.deskDrawer },
        which: 'unprinted',
        depth: 'all',
        self: false,
      },
      copies: 1,
    });
    expect(labelsSent(state).map((x) => x.body.target.id)).toEqual([T.cableBox, T.hdmiCable]);
  });

  it('"Only what lies here" and the drawer\'s own label change the list, as the server lists it', async () => {
    const state = unprinted();
    const { user, mock } = await renderApp(`/p/${P.deskDrawer}`, { state });
    const dialog = await open(user);
    await within(dialog).findByText('2 labels');
    await user.click(within(dialog).getByRole('radio', { name: 'Only what lies here' }));
    expect(await within(dialog).findByText('1 label')).toBeInTheDocument();
    expect(lastQuery(mock)).toMatchObject({ depth: 'direct' });
    await user.click(
      within(dialog).getByRole('switch', { name: /^With the label of .*Desk drawer/ }),
    );
    expect(await within(dialog).findByText('2 labels')).toBeInTheDocument();
    expect(lastQuery(mock)).toMatchObject({ depth: 'direct', self: '1' });
    await user.click(within(dialog).getByRole('radio', { name: 'Everything inside' }));
    expect(await within(dialog).findByText('3 labels')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('radio', { name: 'All' }));
    await waitFor(() => expect(lastQuery(mock)).toMatchObject({ which: 'all', depth: 'all' }));
    await user.click(within(dialog).getByRole('button', { name: 'Print' }));
    await screen.findByText(/labels sent to the printer/);
    expect(mock.lastCall('POST', MANY)?.body).toMatchObject({
      source: { which: 'all', depth: 'all', self: true },
    });
    // In the order a shelf is read: the drawer, its box, what is in the box.
    expect(labelsSent(state).map((x) => x.body.target.id)).toEqual([
      P.deskDrawer,
      T.cableBox,
      T.hdmiCable,
    ]);
  });

  it('a box lists its own contents from its page, with its own label if asked', async () => {
    const state = unprinted();
    const { user, mock } = await renderApp(`/t/${T.cableBox}`, { state });
    await findHeading('Cable box');
    await user.click(await screen.findByRole('button', { name: /^Label everything here/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Label everything here' });
    expect(await within(dialog).findByText('1 label')).toBeInTheDocument();
    expect(lastQuery(mock)).toEqual({
      container: T.cableBox,
      which: 'unprinted',
      depth: 'all',
      self: '0',
    });
    await user.click(
      within(dialog).getByRole('switch', { name: /^With the label of .*Cable box/ }),
    );
    expect(await within(dialog).findByText('2 labels')).toBeInTheDocument();
  });

  it('has nothing to print, and says so, instead of an empty button', async () => {
    const state = withWebhook(); // everything has its label printed
    const { user } = await renderApp(`/p/${P.deskDrawer}`, { state });
    const dialog = await open(user);
    expect(await within(dialog).findByText('Nothing to print')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Print' })).toBeDisabled();
  });

  it('without a webhook "Label everything here" is the batch builder, as before', async () => {
    const { user, router } = await renderApp(`/p/${P.deskDrawer}`);
    await findHeading('Desk drawer');
    await user.click(await screen.findByRole('button', { name: /^Label everything here/ }));
    await waitFor(() => expect(pathOf(router)).toBe('/labels'));
    expect(router.state.location.search).toMatchObject({
      loc: IDS.home,
      unprinted: 1,
      place: P.deskDrawer,
    });
  });

  it('shows how far the job is while it runs, then thanks once it is done', async () => {
    const state = unprinted();
    holdLabelJobs(state, true);
    const { user, mock } = await renderApp(`/p/${P.deskDrawer}`, { state });
    const dialog = await open(user);
    await within(dialog).findByText('2 labels');
    await user.click(within(dialog).getByRole('button', { name: 'Print' }));
    // Queued: nothing is sent yet, and the sheet says where it is.
    const progress = await within(dialog).findByTestId('print-progress');
    expect(progress).toHaveTextContent('0 of 2 sent');
    expect(labelsSent(state)).toHaveLength(0);
    const id = labelPrintJobIds(state)[0] as string;
    workLabelJob(state, id, 1);
    await waitFor(() => expect(progress).toHaveTextContent('1 of 2 sent'), { timeout: 4000 });
    expect(screen.queryByText(/labels sent to the printer/)).toBeNull();
    workLabelJob(state, id);
    expect(
      await screen.findByText('2 labels sent to the printer', {}, { timeout: 4000 }),
    ).toBeInTheDocument();
    // One request made the job; the rest was polling.
    expect(mock.calls.filter((c) => c.method === 'POST' && c.path === MANY)).toHaveLength(1);
  });

  it('a job that finishes with some labels not taken says which, and a new job sends exactly those', async () => {
    const state = unprinted();
    failLabelTargets(state, [T.hdmiCable], 'http_500');
    const { user, mock } = await renderApp(`/p/${P.deskDrawer}`, { state });
    const dialog = await open(user);
    await within(dialog).findByText('2 labels');
    await user.click(within(dialog).getByRole('button', { name: 'Print' }));
    const result = await within(dialog).findByTestId('print-result');
    expect(within(result).getByText('1 of 2 printed')).toBeInTheDocument();
    expect(result).toHaveTextContent('The receiver answered 500 and refused the label.');
    failLabelTargets(state, [T.hdmiCable], null);
    await user.click(within(dialog).getByRole('button', { name: 'Send the unprinted again' }));
    expect(await screen.findByText('1 label sent to the printer')).toBeInTheDocument();
    const posts = mock.calls.filter((c) => c.method === 'POST' && c.path === MANY);
    expect(posts).toHaveLength(2);
    expect(posts[1]?.body).toMatchObject({ targets: [{ kind: 'thing', id: T.hdmiCable }] });
  });

  it('a test of a place without a code says it needs one, and gives it none', async () => {
    const state = unprinted();
    const drawer = state.inventory.places.find((x) => x.id === P.deskDrawer) as StoredPlace;
    drawer.shortCode = null;
    const { user } = await renderApp(`/p/${P.deskDrawer}`, { state });
    const dialog = await open(user);
    await within(dialog).findByText('2 labels');
    await user.click(
      within(dialog).getByRole('switch', { name: /^With the label of .*Desk drawer/ }),
    );
    await within(dialog).findByText('3 labels');
    await user.click(within(dialog).getByRole('switch', { name: 'Send as test' }));
    await user.click(within(dialog).getByRole('button', { name: 'Print' }));
    const result = await within(dialog).findByTestId('print-result');
    expect(within(result).getByText('2 of 3 sent as a test')).toBeInTheDocument();
    expect(result).toHaveTextContent('Has no label code yet.');
    expect(drawer.shortCode).toBeNull();
  });
});

describe('who gets the sheet', () => {
  it('a viewer is offered no printing at all', async () => {
    const { mock } = await renderApp(`/loc/${IDS.home}`, { state: withWebhook('viewer') });
    await screen.findByRole('list', { name: 'Contents of Home' });
    expect(screen.queryByRole('button', { name: 'Select' })).toBeNull();
    expect(mock.calls.some((c) => c.path === labelWebhookPaths.status(IDS.home))).toBe(false);
  });
});
