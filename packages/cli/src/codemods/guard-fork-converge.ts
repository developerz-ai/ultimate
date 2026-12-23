// 32.1.0: `guards/shipped.json` takes `allow` rows, so an exception to a shipped guard no longer
// needs a fork. An `app-<shipped>.ts` fork that differs from the shipped rule only by path or
// specifier exclusions becomes those rows: the fork goes, the shipped guard runs again and takes
// every later fix. A fork that changes the rule itself is the app's own guard: reported, kept.

import { isJsonObject } from '@ultimat3/core';
import {
  parseShippedConfig,
  SHIPPED_GUARD_CONFIG,
  SHIPPED_SEVERITY_FIELD,
  type ShippedSeverity,
} from '../guards-built-in';
import { type AllowRow, holdsToken, SHIPPED_ALLOW_FIELD } from '../guards-built-in-allow';
import { SHIPPED_GUARD_NAMES, shippedGuardForms } from '../templates/scaffold-guards';
import { VERIFY_FLOOR_FILE } from '../verify-floor';
import { GUARD_BASELINE_FIELD } from '../verify-guard-baseline';
import type { Codemod, CodemodApp, CodemodResult, CodemodSkip } from './codemod';
import { readCache } from './codemod-read-cache';
import { appLineWidth } from './filtered-write-chain-ast';
import {
  classifyFork,
  type ForkExclusion,
  type ForkVerdict,
} from './guard-fork-converge-exclusions';
import { guardScripts, scriptsReferencingGuard } from './guard-project-scripts';
import { importersOf, shippedTest } from './guards-lift';
import { guardAliases } from './guards-lift-imports';
import { printJson } from './json-layout';

/** The reason written for an exclusion the fork never explained: true, and visibly a placeholder. */
export const carriedWhy = (name: string): string =>
  `excluded in guards/app-${name}.ts before allow rows existed (carried by x upgrade): restate the reason`;

/** Every current text of a shipped guard; a test passes its own so its fixture stays frozen. */
export type ShippedForms = (name: string) => readonly { readonly source: string }[];

const FORK = /^guards\/app-(.+)\.tsx?$/;

/** The first form the fork is exclusions over; else the reason against the first form. */
function judge(fork: string, forms: readonly { readonly source: string }[]): ForkVerdict {
  const verdicts = forms.map((form) => classifyFork(form.source, fork));
  return (
    verdicts.find((verdict) => verdict.kind === 'exclusions') ??
    verdicts[0] ?? { kind: 'keep', reason: 'the framework ships no guard of that name' }
  );
}

/** A count written for the fork follows the rule back to its shipped name. */
async function moveBaseline(app: CodemodApp, names: readonly string[]): Promise<boolean> {
  const text = await app.read(VERIFY_FLOOR_FILE);
  if (text === undefined) return false;
  let floor: unknown;
  try {
    floor = JSON.parse(text);
  } catch {
    return false;
  }
  const baseline = isJsonObject(floor) ? floor[GUARD_BASELINE_FIELD] : undefined;
  if (!isJsonObject(floor) || !isJsonObject(baseline)) return false;
  const forks = new Map(names.map((name) => [`app-${name}`, name]));
  if (Object.keys(baseline).every((key) => !forks.has(key))) return false;
  // Both names held a count: the shipped guard now reports what the two reported, so they add.
  const moved: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(baseline)) {
    const name = forks.get(key) ?? key;
    const held = Object.hasOwn(moved, name) ? moved[name] : undefined;
    moved[name] = typeof held === 'number' && typeof value === 'number' ? held + value : value;
  }
  await app.write(
    VERIFY_FLOOR_FILE,
    printJson({ ...floor, [GUARD_BASELINE_FIELD]: moved }, await appLineWidth(app)),
  );
  return true;
}

/** Whether a fork's companion test is a released test of `name`, so it holds no case of the app's. */
export type ShippedTestOf = (name: string, test: string) => boolean;

/**
 * A match on a line whose one import, if it has any, is that specifier: the row then excuses only
 * what the fork skipped — never a second import, nor another one that names it in a comment.
 */
const IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)(['"])([^'"\n]+)\1/g;

async function sharedLine(
  app: CodemodApp,
  rows: readonly ForkExclusion[],
): Promise<string | undefined> {
  for (const row of rows) {
    const { match } = row;
    if (match === undefined) continue;
    for (const file of await app.glob(row.glob)) {
      const lines = ((await app.read(file)) ?? '').split('\n');
      for (const [at, line] of lines.entries()) {
        if (!holdsToken(line, match)) continue;
        const imports = [...line.matchAll(IMPORT)].map((found) => found[2] ?? '');
        const where = `${file}:${String(at + 1)}`;
        if (imports.length > 1) {
          return `${where} imports more than ${match} on one line, and an allow row's "match" excuses every finding on its line — put that import on a line of its own, then x upgrade again`;
        }
        const other = imports.find((specifier) => specifier !== match);
        if (other !== undefined) {
          return `${where} holds ${match} but imports '${other}', which a row matching ${match} would excuse — move ${match} off that line, then x upgrade again`;
        }
      }
    }
  }
  return undefined;
}

/** Why the fork cannot go yet, or `undefined` when nothing the app wrote is lost with it. */
async function keptFor(
  app: CodemodApp,
  name: string,
  rows: readonly ForkExclusion[],
  tests: readonly string[],
  shippedTestOf: ShippedTestOf,
): Promise<string | undefined> {
  const scripts = await guardScripts(app);
  const aliases = await guardAliases(app, scripts.scripts);
  const importer = (await importersOf(app, `app-${name}`, aliases.aliases))[0];
  if (importer !== undefined) {
    return `${importer} imports it — move what that file reads into a module of its own, then x upgrade again`;
  }
  // A script naming the fork or its test would point at a file that is gone.
  const selector = scriptsReferencingGuard(scripts.scripts, `app-${name}`)[0];
  if (selector !== undefined) {
    return `${selector} selects it — point that script at the shipped guard or drop it, then x upgrade again`;
  }
  const uncertain = [...aliases.uncertain, ...scripts.unreadable][0];
  if (uncertain !== undefined) {
    return `${uncertain} could not be read to prove nothing imports it — fix it, then x upgrade again`;
  }
  for (const test of tests) {
    // A copy of the shipped test with its import pointed at the fork holds no case of the app's.
    const text = ((await app.read(test)) ?? '').replaceAll(`app-${name}`, name);
    if (!shippedTestOf(name, text)) {
      return `${test} holds cases the shipped test does not — move them into a test of your own, delete ${test}, then x upgrade again`;
    }
  }
  return sharedLine(app, rows);
}

export async function convergeForks(
  given: CodemodApp,
  forms: ShippedForms = shippedGuardForms,
  shippedTestOf: ShippedTestOf = shippedTest,
): Promise<CodemodResult> {
  // Each fork asks who imports it, a walk of the whole app: one read of each file serves them all.
  const app = readCache(given);
  const changed: string[] = [];
  const skipped: CodemodSkip[] = [];
  const configText = await app.read(SHIPPED_GUARD_CONFIG);
  // No config: a legacy app, which holds copies (`vendored-guards`), never forks.
  if (configText === undefined) return { changed, skipped };
  const guards = await app.glob('guards/*.{ts,tsx}');
  const forks = guards.filter((path) => {
    const name = FORK.exec(path)?.[1];
    return name !== undefined && !/\.(?:test|d)$/.test(name) && SHIPPED_GUARD_NAMES.includes(name);
  });
  if (forks.length === 0) return { changed, skipped };
  const parsed = parseShippedConfig(configText);
  if (parsed.problems.length > 0 || parsed.allowProblems.length > 0) {
    const problems = [...parsed.problems, ...parsed.allowProblems].join('; ');
    const reason = `${SHIPPED_GUARD_CONFIG} does not parse (${problems}), so no fork was read against it: fix it, then x upgrade again`;
    return { changed, skipped: [{ path: SHIPPED_GUARD_CONFIG, reason }] };
  }
  // Maps, not Records: a fork named `constructor` must read as absent, never Object.prototype's.
  const severity = new Map<string, ShippedSeverity>(Object.entries(parsed.severity));
  const allow = new Map<string, AllowRow[]>(
    Object.entries(parsed.allow).map(([name, rows]) => [name, [...rows]]),
  );
  const converged: string[] = [];
  for (const path of forks) {
    const name = FORK.exec(path)?.[1] ?? '';
    const verdict = judge((await app.read(path)) ?? '', forms(name));
    if (verdict.kind === 'keep') {
      skipped.push({ path, reason: `kept as this app's own guard: ${verdict.reason}` });
      continue;
    }
    const tests: string[] = [];
    for (const test of [`guards/app-${name}.test.ts`, `guards/app-${name}.test.tsx`]) {
      if (await app.exists(test)) tests.push(test);
    }
    const blocked = await keptFor(app, name, verdict.rows, tests, shippedTestOf);
    if (blocked !== undefined) {
      skipped.push({
        path,
        reason: `kept: it differs from the shipped ${name} only by exclusions, but ${blocked}`,
      });
      continue;
    }
    const rows = allow.get(name) ?? [];
    for (const row of verdict.rows) {
      // An exclusion for a file that is gone would be born stale (X_GUARD_ALLOW_STALE).
      if ((await app.glob(row.glob)).length === 0) continue;
      if (rows.some((held) => held.glob === row.glob && held.match === row.match)) continue;
      rows.push({
        glob: row.glob,
        why: row.why ?? carriedWhy(name),
        ...(row.match === undefined ? {} : { match: row.match }),
      });
    }
    if (rows.length > 0) allow.set(name, rows);
    // `"off"` was there for the fork's sake; without the row the shipped guard reports as it ships.
    if (severity.get(name) === 'off') severity.delete(name);
    for (const doomed of [path, ...tests]) {
      await app.remove(doomed);
      changed.push(doomed);
    }
    converged.push(name);
  }
  if (converged.length === 0) return { changed, skipped };
  await app.write(
    SHIPPED_GUARD_CONFIG,
    printJson(
      {
        [SHIPPED_SEVERITY_FIELD]: Object.fromEntries(severity),
        ...(allow.size === 0 ? {} : { [SHIPPED_ALLOW_FIELD]: Object.fromEntries(allow) }),
      },
      await appLineWidth(app),
    ),
  );
  changed.push(SHIPPED_GUARD_CONFIG);
  if (await moveBaseline(app, converged)) changed.push(VERIFY_FLOOR_FILE);
  return { changed, skipped };
}

export const codemod: Codemod = {
  id: 'guard-fork-converge',
  since: '32.1.0',
  summary: `a guards/app-<shipped>.ts fork that only excludes paths or specifiers becomes ${SHIPPED_GUARD_CONFIG} allow rows, and the shipped guard runs again; any other fork is reported and kept`,
  run: (app) => convergeForks(app),
};
