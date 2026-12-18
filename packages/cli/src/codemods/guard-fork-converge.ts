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
import { type AllowRow, SHIPPED_ALLOW_FIELD } from '../guards-built-in-allow';
import { SHIPPED_GUARD_NAMES, shippedGuardForms } from '../templates/scaffold-guards';
import { VERIFY_FLOOR_FILE } from '../verify-floor';
import { GUARD_BASELINE_FIELD } from '../verify-guard-baseline';
import type { Codemod, CodemodApp, CodemodResult, CodemodSkip } from './codemod';
import { classifyFork, type ForkVerdict } from './guard-fork-converge-exclusions';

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
    `${JSON.stringify({ ...floor, [GUARD_BASELINE_FIELD]: moved }, null, 2)}\n`,
  );
  return true;
}

export async function convergeForks(
  app: CodemodApp,
  forms: ShippedForms = shippedGuardForms,
): Promise<CodemodResult> {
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
    const test = `guards/app-${name}.test.ts`;
    const module = new RegExp(`['"]\\./app-${name}(?:\\.tsx?)?['"]`);
    let importer: string | undefined;
    for (const other of guards) {
      if (other !== path && other !== test && module.test((await app.read(other)) ?? '')) {
        importer = other;
        break;
      }
    }
    if (importer !== undefined) {
      const reason = `kept: it differs from the shipped ${name} only by exclusions, but ${importer} imports it — move what that file reads into a module of its own, then x upgrade again`;
      skipped.push({ path, reason });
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
    await app.remove(path);
    changed.push(path);
    if (await app.exists(test)) {
      await app.remove(test);
      changed.push(test);
    }
    converged.push(name);
  }
  if (converged.length === 0) return { changed, skipped };
  await app.write(
    SHIPPED_GUARD_CONFIG,
    `${JSON.stringify(
      {
        [SHIPPED_SEVERITY_FIELD]: Object.fromEntries(severity),
        ...(allow.size === 0 ? {} : { [SHIPPED_ALLOW_FIELD]: Object.fromEntries(allow) }),
      },
      null,
      2,
    )}\n`,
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
