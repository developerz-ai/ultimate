// Every client `QueryRef` an app writes: the first argument of `useQuery`, and any module `const`
// typed `QueryRef` (what a wrapper hook takes). Pure text in, refs out — `query-ref-drift.ts` holds
// each to the declared query. It under-reports by rule: a ref whose name is computed is no ref here,
// and `useQuery` itself says so in development (`@ultimat3/realtime`'s `use-query-report.ts`).

import type { SourceFile } from './app-boundaries';
import type { Place, ScannedSource, Value, Written } from './query-ref-source';
import { itemsIn, SourceReader, skipBlank } from './query-ref-source';

/** A key that is there and that text cannot evaluate — or that a spread may carry. */
export type Unread = 'unread';

export interface RefSite {
  /** Where the ref's object literal is. */
  readonly at: string;
  readonly line: number;
  readonly name: Written<string>;
  readonly live?: Written<boolean> | Unread;
  readonly entity?: Written<string> | Unread;
}

/** The input literal one call passes. Absent when it is not one, or a spread hides its keys. */
export interface InputSite {
  readonly at: string;
  readonly line: number;
  readonly keys: readonly string[];
}

export interface RefUse {
  readonly ref: RefSite;
  readonly input?: InputSite;
}

const REALTIME = '@ultimat3/realtime';

/** Every local name `imported` has in this file, from `@ultimat3/realtime` and nothing else. */
const localNames = (file: ScannedSource, imported: string): readonly string[] =>
  [...file.bindings]
    .filter(([, bound]) => bound.from === REALTIME && bound.name === imported)
    .map(([local]) => local.replaceAll('$', '\\$'));

/** Past a call's `<…>`, or `index` itself where there is none; `=>` closes nothing. */
function pastTypeArguments(masked: string, index: number): number {
  if (masked[index] !== '<') return index;
  let depth = 0;
  for (let i = index; i < masked.length; i += 1) {
    if (masked[i] === '<') depth += 1;
    else if (masked[i] === '>' && masked[i - 1] !== '=' && --depth === 0) {
      return skipBlank(masked, i + 1);
    }
  }
  return masked.length;
}

/** Where each argument of every call of `name` starts. */
function callsOf(file: ScannedSource, name: string): readonly (readonly number[])[] {
  const calls: (readonly number[])[] = [];
  for (const found of file.masked.matchAll(new RegExp(`(?<![\\w$.])${name}(?![\\w$])\\s*`, 'g'))) {
    const open = pastTypeArguments(file.masked, found.index + found[0].length);
    const args = file.masked[open] === '(' ? itemsIn(file.masked, open) : undefined;
    if (args !== undefined && args.length > 0) calls.push(args);
  }
  return calls;
}

/** Where the value of every module `const` typed `QueryRef` starts, by either spelling. */
function typedRefs(file: ScannedSource, type: string): readonly Place[] {
  const annotated = new RegExp(
    `^(?:export\\s+)?const\\s+[\\w$]+\\s*:\\s*${type}(?![\\w$])[^=;]*=(?![=>])`,
    'gm',
  );
  const satisfied = new RegExp(
    `^(?:export\\s+)?const\\s+[\\w$]+\\s*=(?=\\s*\\{[^{}]*\\}\\s*(?:as\\s+const\\s+)?satisfies\\s+${type}(?![\\w$]))`,
    'gm',
  );
  return [annotated, satisfied]
    .flatMap((pattern) => [...file.masked.matchAll(pattern)])
    .map((found) => ({ at: file.path, index: found.index + found[0].length }));
}

function refOf(reader: SourceReader, value: Value | undefined): RefSite | undefined {
  if (value?.kind !== 'object') return undefined;
  const { at, line, entries, open } = value.read;
  const read = (key: string): Value | Unread | undefined => {
    const place = entries.get(key);
    if (place === undefined) return open ? 'unread' : undefined;
    return reader.valueAt(place) ?? 'unread';
  };
  const name = read('name');
  if (name === undefined || name === 'unread' || name.kind !== 'text') return undefined;
  const live = read('live');
  const entity = read('entity');
  return {
    at,
    line,
    name: name.read,
    ...(live === undefined
      ? {}
      : { live: live !== 'unread' && live.kind === 'flag' ? live.read : 'unread' }),
    ...(entity === undefined
      ? {}
      : { entity: entity !== 'unread' && entity.kind === 'text' ? entity.read : 'unread' }),
  };
}

function inputOf(reader: SourceReader, place: Place | undefined): InputSite | undefined {
  const value = place === undefined ? undefined : reader.valueAt(place);
  if (value?.kind !== 'object' || value.read.open) return undefined;
  const { at, line, entries } = value.read;
  return { at, line, keys: [...entries.keys()] };
}

/** Every ref an app's sources write, once per call that passes it, in path order. */
export function queryRefUses(files: readonly SourceFile[]): readonly RefUse[] {
  const reader = new SourceReader(files);
  // A file that never names the package holds no hook and no `QueryRef` of its own.
  const paths = files.filter((file) => file.source.includes(REALTIME)).map((file) => file.path);
  const uses: RefUse[] = [];
  const add = (ref: RefSite | undefined, input?: InputSite): void => {
    if (ref !== undefined) uses.push({ ref, ...(input === undefined ? {} : { input }) });
  };
  for (const path of paths.sort()) {
    const file = reader.file(path);
    if (file === undefined) continue;
    for (const [first = 0, second] of localNames(file, 'useQuery').flatMap((name) =>
      callsOf(file, name),
    )) {
      add(
        refOf(reader, reader.valueAt({ at: path, index: first })),
        inputOf(reader, second === undefined ? undefined : { at: path, index: second }),
      );
    }
    for (const place of localNames(file, 'QueryRef').flatMap((type) => typedRefs(file, type))) {
      add(refOf(reader, reader.valueAt(place)));
    }
  }
  return uses;
}
