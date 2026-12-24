// 33.2.0: the root package.json holds the `overrides` `x new` writes and `x doctor` asks for: each
// advisory floor no range the framework depends on admits (`doctor-advisory-floors.ts`). The hop
// installs again after a package.json moves, which is what re-resolves the lockfile.

import { isJsonObject } from '@ultimat3/core';
import { ADVISORY_OVERRIDES } from '../doctor-advisory-floors';
import type { Codemod, CodemodResult } from './codemod';
import { child, children, field, parseSource } from './filtered-write-chain-ast';

const NOTHING: CodemodResult = { changed: [], skipped: [] };
const MANIFEST = 'package.json';
const DEPENDENCIES = ['dependencies', 'devDependencies'];

const objectAt = (value: unknown, key: string): Record<string, unknown> => {
  const found = isJsonObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;
  return isJsonObject(found) ? found : {};
};

/** Whether a range the app wrote starts at the floor or past it; one this cannot read does not. */
const holdsFloor = (range: unknown, floor: string): boolean => {
  const from = typeof range === 'string' ? /^(?:[~^]|>= ?)?(\d+\.\d+\.\d+)$/.exec(range) : null;
  return from !== null && Bun.semver.order(from[1] ?? '', floor.replace(/^\^/, '')) >= 0;
};

interface Merged {
  /** `overrides` with each floor the app does not decide itself; undefined when it decides all. */
  readonly next: Record<string, unknown> | undefined;
  /** What it decided below the floor: `parse5 7.2.0, which does not hold parse5 at ^8.1.1`. */
  readonly below: readonly string[];
}

function merged(manifest: Record<string, unknown>): Merged {
  const held = objectAt(manifest, 'overrides');
  const resolutions = objectAt(manifest, 'resolutions');
  const next = { ...held };
  const below: string[] = [];
  let added = false;
  for (const [under, floors] of Object.entries(ADVISORY_OVERRIDES)) {
    for (const [name, to] of Object.entries(floors)) {
      // The app's own word on the package, wherever it says it: a string for `under` pins it whole.
      const own = [objectAt(held, under), held, resolutions].find((at) => Object.hasOwn(at, name));
      const whole = Object.hasOwn(held, under) && !isJsonObject(held[under]);
      if (own !== undefined || whole) {
        const said: unknown = own === undefined ? held[under] : own[name];
        if (own === undefined || !holdsFloor(said, to)) {
          const what = own === undefined ? under : name;
          const range = typeof said === 'string' ? said : JSON.stringify(said);
          below.push(`${what} ${range}, which does not hold ${name} at ${to}`);
        }
        continue;
      }
      next[under] = { ...objectAt(next, under), [name]: to };
      added = true;
    }
  }
  return { next: added ? next : undefined, below };
}

/** `source` with its root `overrides` set, every other byte as the app wrote it. */
async function withOverrides(source: string, value: unknown): Promise<string | undefined> {
  // JSON is an expression: parenthesised, Babel places its keys one column to the right.
  const program = child(await parseSource(`(${source})`, 'package.json.ts'), 'program');
  const root = child(children(program, 'body')[0], 'expression');
  const properties = children(root, 'properties');
  const last = properties.at(-1);
  if (root === undefined || last === undefined) return undefined;
  const unit = /\n([ \t]+)"/.exec(source)?.[1] ?? '  ';
  const text = JSON.stringify(value, null, unit).replaceAll('\n', `\n${unit}`);
  const held = properties.find((one) => {
    const key = child(one, 'key');
    return key !== undefined && field(key, 'value') === 'overrides';
  });
  const old = child(held, 'value');
  return old === undefined
    ? `${source.slice(0, last.end - 1)},\n${unit}"overrides": ${text}${source.slice(last.end - 1)}`
    : `${source.slice(0, old.start - 1)}${text}${source.slice(old.end - 1)}`;
}

export const codemod: Codemod = {
  id: 'advisory-overrides',
  // Repaired since 33.2.0, which said nothing of what it left: an app on it runs this again.
  since: '33.3.0',
  summary: `package.json overrides hold ${Object.values(ADVISORY_OVERRIDES)
    .flatMap((floors) => Object.entries(floors))
    .map(([name, to]) => `${name} ${to}`)
    .join(', ')}, the advisory floors no declared range reaches, as x new writes them`,
  async run(app) {
    const source = await app.read(MANIFEST);
    if (source === undefined) return NOTHING;
    let manifest: unknown;
    try {
      manifest = JSON.parse(source);
    } catch {
      // Not swallowed: `bun install`, the hop's own first step, refuses a manifest that does not parse.
      return NOTHING;
    }
    if (!isJsonObject(manifest)) return NOTHING;
    // The package that brings the compiler in: an app without it resolves nothing to floor.
    if (!DEPENDENCIES.some((key) => Object.hasOwn(objectAt(manifest, key), '@ultimat3/cli'))) {
      return NOTHING;
    }
    const { next: overrides, below } = merged(manifest);
    const skipped = below.map((what) => ({
      path: MANIFEST,
      reason: `its own overrides or resolutions say ${what}, the first release past its npm advisories: the app's pin was kept, so raise it by hand`,
    }));
    const next = overrides === undefined ? undefined : await withOverrides(source, overrides);
    if (next === undefined) return { changed: [], skipped };
    await app.write(MANIFEST, next);
    return { changed: [MANIFEST], skipped };
  },
};
