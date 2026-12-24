// A plural slice name pluralised again into a table: `x g resource posts` declared
// `entity('postses')`, and `x g query top-posts` — whose plan writes the slice's missing
// `entity.ts` — printed `create top_postses`. Decided on the planned files, so every generator
// that writes an entity is covered the day it starts to, and none that writes none is judged.

import { BadFlagError } from './errors';
import type { Generator } from './generate-kinds';
import type { GeneratedFile } from './templates';
import { kebab, names, singularOf } from './templates/naming';

/** The slice directory of every `entity.ts` this plan would actually write. */
function writtenEntitySlices(
  files: readonly GeneratedFile[],
  exists: (path: string) => boolean,
): readonly string[] {
  return files.flatMap((file) => {
    if (!file.path.endsWith('/entity.ts')) return [];
    // A slice module is written only when the slice lacks it: an `entity.ts` already on disk
    // declares whatever table its author chose, and this run adds no table at all.
    if (file.merge === 'if-absent' && exists(file.path)) return [];
    return [file.path.split('/').at(-2) ?? ''];
  });
}

/** The same words with `--feature`'s value, the word after it, in the singular. */
const into = (rest: readonly string[], singular: string): readonly string[] =>
  rest.map((word, index) => (rest[index - 1] === '--feature' ? singular : word));

const refusal = (
  kind: Generator,
  flag: 'name' | 'feature',
  word: string,
  table: string,
  fix: string,
): BadFlagError =>
  new BadFlagError({
    flag,
    command: `g ${kind}`,
    reason: `"${word}" is already plural, and the entity this run writes pluralises it again for its table — "${table}"`,
    fix,
  });

/**
 * Refuses a plan whose entity would pluralise a plural into its table. The fix names the singular
 * where the plural came from: the generator's name, or `--feature`.
 */
export function refusePluralTable(
  files: readonly GeneratedFile[],
  kind: Generator,
  name: string,
  feature: string | undefined,
  exists: (path: string) => boolean,
  /** The words after the name, columns and flags (`reproducedFlags`): a fix hands them back. */
  rest: readonly string[] = feature === undefined ? [] : ['--feature', feature],
): void {
  // `x g entity` names its table after the ENTITY, in `entity.ts` and `entity-<name>.ts` alike: a
  // slice may be plural (`posts/`), and its singular names a second slice. Every other kind that
  // plants an `entity.ts` names it after the slice.
  if (kind === 'entity') {
    const single = singularOf(kebab(name));
    if (single === undefined) return;
    throw refusal(kind, 'name', name, names(name).table, ['x g', kind, single, ...rest].join(' '));
  }
  for (const slice of writtenEntitySlices(files, exists)) {
    const singular = singularOf(slice);
    if (singular === undefined) continue;
    const fromFeature = feature !== undefined && kebab(feature) === slice;
    throw refusal(
      kind,
      fromFeature ? 'feature' : 'name',
      fromFeature ? feature : name,
      names(slice).table,
      fromFeature
        ? ['x g', kind, name, ...into(rest, singular)].join(' ')
        : ['x g', kind, singular, ...rest].join(' '),
    );
  }
}
