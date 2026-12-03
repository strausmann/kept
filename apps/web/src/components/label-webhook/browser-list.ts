/**
 * What the batch builder takes of a list the print sheet was about to send: it prints one kind a
 * batch, as `?things=` or `?places=` (labels.tsx). A list of one kind goes over whole, in order; a
 * mixed one (the contents of a place: its things and the places inside it) goes as its things, which
 * is what "Label everything here" has always sent there.
 */
import type { ManyTarget } from './print-many-dialog';

export type BuilderSearch = { loc: string; things: string } | { loc: string; places: string };

/** The most ids the builder reads from its address (labels.tsx `ids`). */
const MAX_IDS = 500;

export function builderSearch(
  locationId: string,
  targets: readonly Pick<ManyTarget, 'kind' | 'id'>[],
): BuilderSearch {
  const things = targets.filter((x) => x.kind === 'thing').map((x) => x.id);
  const places = targets.filter((x) => x.kind === 'place').map((x) => x.id);
  if (things.length === 0 && places.length > 0) {
    return { loc: locationId, places: places.slice(0, MAX_IDS).join(',') };
  }
  return { loc: locationId, things: things.slice(0, MAX_IDS).join(',') };
}
