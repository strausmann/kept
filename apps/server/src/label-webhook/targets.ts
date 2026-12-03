import { compartmentOf, gridOf, parseCell } from '@kept/shared';
import type pg from 'pg';
import { z } from 'zod';
import type { KeptApp } from '../http/app.js';
import { notFound } from '../http/errors.js';
import type { InventoryDeps } from '../http/routes.js';
import { scopedRead } from '../http/write.js';
import { labelPrintedSql, shownCodeSql } from '../labels/printed-sql.js';
import { requireCan, requireMembership } from '../locations/access.js';
import { placeOrderSql, thingNameSql } from '../places/order.js';
import { layoutOf } from '../templates/furniture-view.js';
import { MAX_JOB_LABELS } from './limits.js';
import type { PrintContext } from './print-many.js';

// Which labels "print the contents" of a place or a container prints (kept#624): the server walks
// the tree, as the caller, so that the list is the one the browse view would show and a client
// never has to assemble it from partial views.
//
// GET /api/v1/locations/:id/label-webhook/targets
//     ?place=<id> | ?container=<id>      the place, or the thing that holds the others
//     &which=unprinted|all               unprinted (default): only labels never printed
//     &depth=direct|all                  all (default, as "Label everything here" always was): the
//                                        places inside it and everything in them;
//                                        direct: only what lies right here
//     &self=0|1                          with the place's or container's own label first
//   → {targets: [{kind, id, name, shortCode}], pending, more}
//
// The order is the one a person reads a shelf in: the place or container first, then what is
// in it (a thing, then what a container holds), then the places inside it, a piece of furniture's
// compartments in counting order, each of them the same way. `pending` counts the things that have
// no short code yet (they can't be printed); a place without one is listed, printing it gives it
// one. `more` is what a list this long leaves out.

const IdParams = z.object({ id: z.uuid() });
export const Query = z
  .strictObject({
    place: z.uuid().optional(),
    container: z.uuid().optional(),
    which: z.enum(['unprinted', 'all']).default('unprinted'),
    depth: z.enum(['direct', 'all']).default('all'),
    self: z.enum(['0', '1']).default('0'),
  })
  .refine((q) => (q.place === undefined) !== (q.container === undefined), {
    message: 'Name a place or a container, one of them.',
  });

export const Answer = z.object({
  targets: z.array(
    z.object({
      kind: z.enum(['thing', 'place']),
      id: z.string(),
      name: z.string(),
      /** A place that has none yet is given one when it is printed. */
      shortCode: z.string().nullable(),
    }),
  ),
  pending: z.number().int(),
  more: z.number().int(),
});

export type Node = {
  kind: 'thing' | 'place';
  id: string;
  name: string;
  code: string | null;
  printed: boolean;
};
type PlaceRow = Node & {
  parent_id: string | null;
  layout: unknown;
  cell: unknown;
  is_unplaced: boolean;
};
type ThingRow = Node & { place_id: string | null; container_id: string | null };

const PLACE_COLUMNS = `p.id, p.parent_id, p.name, p.layout, p.cell, p.is_unplaced,
  ${shownCodeSql('place_id', 'p.id')} AS code, ${labelPrintedSql('place_id', 'p.id')} AS printed`;
const THING_COLUMNS = `t.id, t.place_id, t.container_id, coalesce(t.name, '') AS name,
  ${shownCodeSql('thing_id', 't.id')} AS code, ${labelPrintedSql('thing_id', 't.id')} AS printed`;

/** A piece of furniture's compartments in counting order, then whatever else is in it. */
function inCountingOrder(parent: PlaceRow, kids: PlaceRow[]): PlaceRow[] {
  const layout = layoutOf(parent.layout);
  if (!layout) return kids;
  const grid = gridOf(layout);
  const numbered = kids.flatMap((k) => {
    const cell = parseCell(k.cell);
    return cell ? [{ k, n: compartmentOf({ id: k.id, name: k.name, cell }, grid, [], []).n }] : [];
  });
  const loose = kids.filter((k) => !parseCell(k.cell));
  return [...numbered.sort((a, b) => a.n - b.n).map((x) => x.k), ...loose];
}

export function targetRoutes(app: KeptApp, deps: InventoryDeps, ctx: PrintContext): void {
  const { pools } = deps;

  app.get(
    '/api/v1/locations/:id/label-webhook/targets',
    {
      config: ctx.inLocation,
      schema: { params: IdParams, querystring: Query, response: { 200: Answer } },
    },
    async (req) => {
      const locationId = req.params.id.toLowerCase();
      const q = req.query;
      return scopedRead(pools, req, async (_tx, client) => {
        const { role } = await requireMembership(client, locationId);
        requireCan(role, 'labels.use');
        return targetsOf(client, locationId, q);
      });
    },
  );
}

export async function targetsOf(
  client: pg.ClientBase,
  locationId: string,
  q: z.infer<typeof Query>,
): Promise<z.infer<typeof Answer>> {
  const all = q.depth === 'all';
  const wantSelf = q.self === '1';

  // The root, read as the caller: one in another location, in the trash or out of sight is a 404.
  const rootId = (q.place ?? q.container) as string;
  const rootIsPlace = q.place !== undefined;
  const rootRows = rootIsPlace
    ? (
        await client.query<PlaceRow>(
          `SELECT ${PLACE_COLUMNS} FROM public.places p
            WHERE p.id = $1 AND p.location_id = $2 AND p.deleted_at IS NULL`,
          [rootId, locationId],
        )
      ).rows.map((r) => ({ ...r, kind: 'place' as const }))
    : (
        await client.query<ThingRow>(
          `SELECT ${THING_COLUMNS} FROM public.things t
            WHERE t.id = $1 AND t.location_id = $2 AND t.deleted_at IS NULL`,
          [rootId, locationId],
        )
      ).rows.map((r) => ({ ...r, kind: 'thing' as const }));
  const root = rootRows[0];
  if (!root) throw notFound();

  // The places in scope (the root, and with depth `all` everything below it).
  const places: PlaceRow[] =
    rootIsPlace && all
      ? (
          await client.query<PlaceRow>(
            `WITH RECURSIVE sub(id) AS (
               SELECT p.id FROM public.places p WHERE p.id = $1 AND p.deleted_at IS NULL
               UNION
               SELECT c.id FROM public.places c JOIN sub ON c.parent_id = sub.id
                WHERE c.deleted_at IS NULL)
             SELECT ${PLACE_COLUMNS} FROM sub JOIN public.places p ON p.id = sub.id
              ORDER BY ${placeOrderSql('p')}`,
            [rootId],
          )
        ).rows.map((r) => ({ ...r, kind: 'place' as const }))
      : rootIsPlace
        ? [root as PlaceRow]
        : [];

  // The things in scope, each with where it lies.
  const seed = rootIsPlace ? 't.place_id = ANY ($1::uuid[])' : 't.container_id = ANY ($1::uuid[])';
  const seedIds = rootIsPlace ? places.map((p) => p.id) : [rootId];
  const things = (
    await client.query<ThingRow>(
      all
        ? `WITH RECURSIVE inside(id) AS (
             SELECT t.id FROM public.things t WHERE t.deleted_at IS NULL AND ${seed}
             UNION
             SELECT t.id FROM public.things t JOIN inside i ON t.container_id = i.id
              WHERE t.deleted_at IS NULL)
           SELECT ${THING_COLUMNS} FROM inside i JOIN public.things t ON t.id = i.id
            ORDER BY ${thingNameSql('t')}, t.id`
        : `SELECT ${THING_COLUMNS} FROM public.things t
            WHERE t.deleted_at IS NULL AND ${seed}
            ORDER BY ${thingNameSql('t')}, t.id`,
      [seedIds],
    )
  ).rows.map((r) => ({ ...r, kind: 'thing' as const }));

  const inPlace = new Map<string, ThingRow[]>();
  const inThing = new Map<string, ThingRow[]>();
  for (const t of things) {
    const [map, key] = t.container_id ? [inThing, t.container_id] : [inPlace, t.place_id];
    if (key) map.set(key, [...(map.get(key) ?? []), t]);
  }
  const kidsOf = new Map<string, PlaceRow[]>();
  for (const p of places) {
    if (p.parent_id && p.id !== rootId) {
      kidsOf.set(p.parent_id, [...(kidsOf.get(p.parent_id) ?? []), p]);
    }
  }

  // The walk: in the order a person reads a shelf.
  const walked: Node[] = [];
  const thingWith = (t: ThingRow) => {
    walked.push(t);
    for (const inner of inThing.get(t.id) ?? []) thingWith(inner);
  };
  const placeWith = (p: PlaceRow) => {
    if (p.id !== rootId && !p.is_unplaced) walked.push(p);
    for (const t of inPlace.get(p.id) ?? []) thingWith(t);
    for (const k of inCountingOrder(p, kidsOf.get(p.id) ?? [])) placeWith(k);
  };
  if (rootIsPlace) placeWith(root as PlaceRow);
  else for (const t of inThing.get(rootId) ?? []) thingWith(t);

  // The root's own label comes first, when asked for, whatever `which` says; the rest are the
  // ones `which` lets through. A thing with no short code yet can't be printed: counted, not listed
  // (a place without one is listed: printing it gives it one).
  const wanted = walked.filter((n) => q.which === 'all' || !n.printed);
  const withSelf = wantSelf && !(root.kind === 'place' && (root as PlaceRow).is_unplaced);
  const candidates = withSelf ? [root as Node, ...wanted] : wanted;
  const printable = candidates.filter((n) => n.kind === 'place' || n.code !== null);
  const kept = printable.slice(0, MAX_JOB_LABELS);
  return {
    targets: kept.map((n) => ({
      kind: n.kind,
      id: n.id,
      name: n.name,
      shortCode: n.code,
    })),
    pending: candidates.length - printable.length,
    more: printable.length - kept.length,
  };
}

/**
 * A piece of furniture's compartments, in counting order, with the furniture's own label first
 * when asked: the list "Print their labels" prints. A place that is not furniture has none.
 */
export async function compartmentTargets(
  client: pg.ClientBase,
  locationId: string,
  placeId: string,
  self: boolean,
): Promise<Node[]> {
  const { rows: rootRows } = await client.query<PlaceRow>(
    `SELECT ${PLACE_COLUMNS} FROM public.places p
      WHERE p.id = $1 AND p.location_id = $2 AND p.deleted_at IS NULL AND NOT p.is_unplaced`,
    [placeId, locationId],
  );
  const root = rootRows[0];
  if (!root) throw notFound();
  const { rows: kids } = await client.query<PlaceRow>(
    `SELECT ${PLACE_COLUMNS} FROM public.places p
      WHERE p.parent_id = $1 AND p.deleted_at IS NULL AND p.cell IS NOT NULL
      ORDER BY ${placeOrderSql('p')}`,
    [placeId],
  );
  const places = inCountingOrder(root, kids).filter((k) => parseCell(k.cell));
  return [...(self ? [root] : []), ...places].map((r) => ({
    kind: 'place' as const,
    id: r.id,
    name: r.name,
    code: r.code,
    printed: r.printed,
  }));
}
