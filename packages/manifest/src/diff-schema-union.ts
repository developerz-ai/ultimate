// Two unions, variant by variant: by the kind of value each is about, then by a member that names it,
// then by what is left when the equal ones are set aside. Last comes what no variant says alone:
// whether a value may be read by another one than before.

import type { Arm } from './diff-schema-arms';
import { merged, paired } from './diff-schema-arms';
import type { Facet } from './diff-schema-facets';
import { notJudged, READ_APART } from './diff-schema-facets';
import { orderFree, readAs } from './diff-schema-order';
import { INSTANT, typesOf, typeWords } from './diff-schema-read';
import type { Changes, Walk } from './diff-schema-walk';
import { breaks, equal, judged } from './diff-schema-walk';

export function compareArms(
  walk: Walk,
  path: string,
  before: readonly Arm[],
  after: readonly Arm[],
): Changes {
  if (before.length === after.length) {
    const inPlace = before.flatMap((arm, at) => walk.compare(path, arm, after[at]));
    // Each stands where it stood and takes what it took: whichever read a value reads it still.
    if (before.length === 1 || inPlace.every(({ kind }) => kind === 'internal')) return inPlace;
  }
  const changes = compareKinds(walk, path, before, after);
  const free = [before, after].every((arms) => orderFree(walk.direction, arms));
  if (breaks(changes) || free) return changes;
  return [...changes, ...judged(path, walk.direction, [READ_APART])];
}

/** The arms by the kind of value each is about, then one by one within a kind. */
function compareKinds(
  walk: Walk,
  path: string,
  before: readonly Arm[],
  after: readonly Arm[],
): Changes {
  const kinds = [...new Set([...before, ...after].map(readAs))];
  const about = (arms: readonly Arm[], kind: string | undefined): readonly Arm[] =>
    merged(arms.filter((arm) => readAs(arm) === kind));
  const gone = kinds.filter((kind) => about(after, kind).length === 0);
  const come = kinds.filter((kind) => about(before, kind).length === 0);
  const kept = kinds.filter((kind) => !gone.includes(kind) && !come.includes(kind));
  const [left, joined] = [gone, come].map((some, side) =>
    some.flatMap((kind) => about(side === 0 ? before : after, kind)),
  );
  const words = (some: typeof kinds, arms: readonly Arm[]): string =>
    typeWords(
      new Set(some.flatMap((kind) => about(arms, kind).flatMap((arm) => [...typesOf(arm)]))),
    );
  const [lost, gained] = [words(gone, before), words(come, after)];
  // An instant beside a text is no wider and no narrower to a reader: it takes the text's place.
  const instant = walk.direction === 'output' && [...gone, ...come].includes(INSTANT);
  const swap: readonly Facet[] =
    gone.length > 0 && come.length > 0
      ? [{ relation: 'other', detail: `type ${lost} -> ${gained}` }]
      : gone.length > 0
        ? [{ relation: instant ? 'other' : 'narrower', detail: `${lost} removed` }]
        : come.length > 0
          ? [{ relation: instant ? 'other' : 'wider', detail: `${gained} added` }]
          : [];
  return [
    // One for one is that variant retyped: `any` made a text, a date opened up to any text.
    ...(left?.length === 1 && joined?.length === 1
      ? walk.compare(path, left[0], joined[0])
      : judged(path, walk.direction, swap)),
    ...kept.flatMap((kind) => compareKind(walk, path, about(before, kind), about(after, kind))),
  ];
}

/** Arms about one kind of value: a single one on each side, tagged objects, or neither. */
function compareKind(
  walk: Walk,
  path: string,
  before: readonly Arm[],
  after: readonly Arm[],
): Changes {
  if (before.length === 1 && after.length === 1) return walk.compare(path, before[0], after[0]);
  const { direction } = walk;
  const pairs = paired(before, after);
  if (pairs === undefined) return compareLeft(walk, path, before, after);
  return pairs.flatMap(({ label, before: was, after: now }): Changes => {
    const at = `${path}${label}`;
    if (now === undefined) {
      return judged(at, direction, [{ relation: 'narrower', detail: 'variant removed' }]);
    }
    if (was === undefined) {
      return judged(at, direction, [{ relation: 'wider', detail: 'variant added' }]);
    }
    return walk.compare(at, was, now);
  });
}

/** Arms no member tells apart: the equal ones set aside, then the rest in the order they stand. */
function compareLeft(
  walk: Walk,
  path: string,
  before: readonly Arm[],
  after: readonly Arm[],
): Changes {
  const now = [...after];
  const was = before.filter((arm) => {
    const at = now.findIndex((other) => equal(walk.work, arm, other));
    if (at >= 0) now.splice(at, 1);
    return at < 0;
  });
  const told = was.flatMap((arm, at) => walk.compare(path, arm, now[at]));
  // Several that break may be several that changed places, and then each is held against another.
  if (was.length === now.length && (was.length < 2 || !breaks(told))) return told;
  const facet: Facet =
    was.length > 0 && now.length > 0
      ? notJudged('anyOf')
      : was.length > 0
        ? { relation: 'narrower', detail: `${was.length} of ${before.length} variants removed` }
        : { relation: 'wider', detail: `${now.length} of ${after.length} variants added` };
  return judged(path, walk.direction, [facet]);
}
