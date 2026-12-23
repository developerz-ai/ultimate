// The superseded row no pattern can match: an app's own fork of a shipped guard (`guards/app-<name>
// .ts`, the shipped rule off beside it) that no longer finds anything the shipped guard would not.
// Judged by running both on this tree, as `boundaries` does; `doctor-superseded.ts` reports it.

// why: Bun ships no equivalent for either: `join` builds the host-separator path, and
// `pathToFileURL` is the only spelling of an absolute path `import()` accepts on every host.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isJsonObject } from '@ultimat3/core';
import { type GuardSources, guardSources } from './guard-sources';
import { readShippedConfig, SHIPPED_GUARD_CONFIG } from './guards-built-in';
import { dropAllowed, lineReader, locationOf } from './guards-built-in-allow';
import { materializeGuard } from './guards-materialize';
import { GUARD_DIR, guardPaths } from './guards-paths';
import { SHIPPED_GUARD_NAMES } from './guards-shipped-names';
import type { Finding } from './output';
import { quoteArg } from './shell-quote';

/** A fork the shipped guard can take over from: the files that go with it. */
export interface RetirableFork {
  readonly name: string;
  readonly files: readonly string[];
}

type Check = (root: string, sources: GuardSources) => unknown;

const checkOf = (loaded: unknown): Check | undefined => {
  const guard = isJsonObject(loaded) ? loaded['guard'] : undefined;
  const check = isJsonObject(guard) ? guard['check'] : undefined;
  return typeof check === 'function' ? (check.bind(guard) as Check) : undefined;
};

/**
 * What one guard module finds here, or undefined when it answered nothing readable. Not swallowed:
 * a fork that throws is red on `boundaries` already, and an unmeasured pair is never offered.
 */
async function measured(
  file: string,
  root: string,
  sources: GuardSources,
): Promise<readonly Finding[] | undefined> {
  try {
    const returned = await checkOf(await import(pathToFileURL(file).href))?.(root, sources);
    return Array.isArray(returned) ? (returned as readonly Finding[]) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Every fork whose shipped guard finds nothing on this tree, the app's allow rows applied. One that
 * finds something itself holds a rule of its own — or a counted baseline — and is left out.
 */
export async function retirableForks(root: string): Promise<readonly RetirableFork[]> {
  const paths = await guardPaths(root);
  const forks = SHIPPED_GUARD_NAMES.flatMap((name) => {
    const path = paths.find((held) => new RegExp(`^${GUARD_DIR}/app-${name}\\.tsx?$`).test(held));
    return path === undefined ? [] : [{ name, path }];
  });
  if (forks.length === 0) return [];
  const { allow } = await readShippedConfig(root);
  const sources = guardSources(root);
  const read = lineReader(root);
  const retirable: RetirableFork[] = [];
  for (const { name, path } of forks) {
    const shipped = await measured(await materializeGuard(root, name), root, sources);
    if (shipped === undefined) continue;
    // A finding on the fork itself (a colour in its own sample) goes with the fork.
    const elsewhere = shipped.filter(({ at }) => locationOf(at)?.path !== path);
    if ((await dropAllowed(elsewhere, allow[name], read)).kept.length > 0) continue;
    const own = await measured(join(root, path), root, sources);
    if (own === undefined || own.length > 0) continue;
    const test = path.replace(/(\.tsx?)$/, '.test$1');
    const files = (await Bun.file(join(root, test)).exists()) ? [path, test] : [path];
    retirable.push({ name, files });
  }
  return retirable;
}

/** One finding for all of them: the decision is the same edit, taken per name the command lists. */
export function forkedGuardFinding(
  forks: readonly RetirableFork[],
): Pick<Finding, 'cause' | 'fix' | 'at'> | undefined {
  const [first] = forks;
  if (first === undefined) return undefined;
  const names = forks.map(({ name }) => name).join(', ');
  const files = forks.flatMap((fork) => fork.files);
  return {
    cause: `${GUARD_DIR}/ forks ${String(forks.length)} shipped guard(s), and a fork misses every later fix to its rule, though the fork and the shipped guard both find nothing on this tree: ${names}`,
    fix: `git rm ${quoteArg(files)}   # leave out a fork whose stricter rule the app still wants; delete each removed name's "off" row in ${SHIPPED_GUARD_CONFIG}, then: x verify --only boundaries --json`,
    at: first.files[0] ?? GUARD_DIR,
  };
}
