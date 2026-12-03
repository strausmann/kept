import { describe, expect, it } from 'vitest';
import { builderSearch } from './browser-list';

const thing = (id: string) => ({ kind: 'thing' as const, id });
const place = (id: string) => ({ kind: 'place' as const, id });

describe('what the batch builder gets of a print list', () => {
  it('a list of things goes as things, in order', () => {
    expect(builderSearch('L', [thing('b'), thing('a')])).toEqual({ loc: 'L', things: 'b,a' });
  });

  it('a list of places goes as places, in order: the furniture, then its compartments', () => {
    expect(builderSearch('L', [place('shelf'), place('c1'), place('c2')])).toEqual({
      loc: 'L',
      places: 'shelf,c1,c2',
    });
  });

  it('a mixed list goes as its things, as "Label everything here" always did', () => {
    expect(builderSearch('L', [place('p'), thing('a'), thing('b')])).toEqual({
      loc: 'L',
      things: 'a,b',
    });
  });

  it('stops at the 500 the builder reads', () => {
    const many = Array.from({ length: 600 }, (_, i) => thing(`t${i}`));
    expect(builderSearch('L', many)).toMatchObject({ loc: 'L' });
    expect((builderSearch('L', many) as { things: string }).things.split(',').length).toBe(500);
  });
});
