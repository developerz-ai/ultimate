// The major-32 lift of a shipped guard from report-only to gating, one body for every guard that
// moves: a `warning` row goes; a shipped vendored copy goes with its tests unless one holds the
// app's own cases or another file imports it (all kept, reported once); an edited copy loses only
// its `warning` severity (`guards-lift-severity.ts`). An `error` or `off` row is the app's and stays.

// why: Bun ships no path normaliser; an importer's relative specifier is resolved against its file.
import { posix } from 'node:path';
import { maskLiterals } from '@ultimat3/core';
import {
  parseShippedConfig,
  SHIPPED_GUARD_CONFIG,
  SHIPPED_SEVERITY_FIELD,
  vendoredPath,
} from '../guards-built-in';
import { guardFormHash, sameText, shippedFormSeverity } from '../guards-vendored';
import { scanAllImports } from '../import-scan';
import { RELEASED_GUARD_TEST_FORMS } from '../templates/guard-released-forms';
import { shippedGuardTest } from '../templates/scaffold-guards';
import type { CodemodApp, CodemodResult } from './codemod';
import { unifiedDiff } from './engine-diff';
import { liftSeverity } from './guards-lift-severity';

/** The rows file without these guards' `warning` rows; `undefined` when nothing moves. */
async function dropWarningRows(
  app: CodemodApp,
  guards: readonly string[],
): Promise<string | undefined> {
  const text = await app.read(SHIPPED_GUARD_CONFIG);
  const parsed = text === undefined ? undefined : parseShippedConfig(text);
  if (parsed === undefined || parsed.problems.length > 0) return undefined;
  const kept = Object.entries(parsed.severity).filter(
    ([name, row]) => !(row === 'warning' && guards.some((guard) => guard === name)),
  );
  if (kept.length === Object.keys(parsed.severity).length) return undefined;
  return `${JSON.stringify({ [SHIPPED_SEVERITY_FIELD]: Object.fromEntries(kept) }, null, 2)}\n`;
}

/** Whether a companion test is one a release wrote, so it holds no case of the app's. */
function shippedTest(name: string, test: string): boolean {
  if (sameText(test, shippedGuardTest(name) ?? '')) return true;
  // Hashes of public template text, never a secret: a set lookup is the right comparison.
  const known = Object.hasOwn(RELEASED_GUARD_TEST_FORMS, name)
    ? RELEASED_GUARD_TEST_FORMS[name]
    : [];
  const form = guardFormHash(test);
  return (known ?? []).some((released) => released === form);
}

/** An unreadable candidate mentioning the guard is kept for manual review. */
function referencesGuard(path: string, source: string, target: string): boolean {
  try {
    return scanAllImports({ path, source }, maskLiterals(source)).some((specifier) => {
      if (!specifier.startsWith('.')) return false;
      const resolved = posix
        .normalize(posix.join(posix.dirname(path), specifier))
        .replace(/\.(?:[cm]?[jt]sx?)$/, '');
      return resolved === target || resolved === `${target}.test`;
    });
  } catch {
    return source.includes(target.split('/').at(-1) ?? target);
  }
}

/**
 * Every app source besides the guard's own companions that imports `guards/<name>`.
 * Root scripts and tests can use the guard just like workspace source does.
 */
async function importersOf(app: CodemodApp, name: string): Promise<readonly string[]> {
  const target = `guards/${name}`;
  const own = new Set([`${target}.ts`, `${target}.tsx`, `${target}.test.ts`, `${target}.test.tsx`]);
  const candidates = (await app.glob('**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}')).filter(
    (path) => !own.has(path) && !path.split('/').includes('node_modules'),
  );
  const found: string[] = [];
  for (const path of [...new Set(candidates)].sort()) {
    const source = (await app.read(path)) ?? '';
    if (referencesGuard(path, source, target)) found.push(path);
  }
  return found;
}

/** The codemod body that makes `guards` gate in an app holding a report-only form of any. */
export const liftToError =
  (guards: readonly string[]) =>
  async (app: CodemodApp): Promise<CodemodResult> => {
    const changed: string[] = [];
    const skipped: CodemodResult['skipped'] = [];
    const shippedConfig = await app.read(SHIPPED_GUARD_CONFIG);
    const builtInsGate =
      shippedConfig !== undefined && parseShippedConfig(shippedConfig).problems.length === 0;
    const rows = await dropWarningRows(app, guards);
    if (rows !== undefined) {
      await app.write(SHIPPED_GUARD_CONFIG, rows);
      changed.push(SHIPPED_GUARD_CONFIG);
    }
    const held = await app.glob('guards/*.{ts,tsx}');
    for (const name of guards) {
      const path = vendoredPath(held, name);
      const copy = path === undefined ? undefined : await app.read(path);
      if (path === undefined || copy === undefined) continue;
      // Every companion, `.test.ts` and `.test.tsx`, judged before any file goes.
      const tests: (readonly [string, string])[] = [];
      for (const testPath of [`guards/${name}.test.ts`, `guards/${name}.test.tsx`]) {
        const test = await app.read(testPath);
        if (test !== undefined) tests.push([testPath, test]);
      }
      const shipped = shippedFormSeverity(name, copy) !== undefined;
      const every = [path, ...tests.map(([testPath]) => testPath)].join(' ');
      const edited = tests.filter(([, test]) => !shippedTest(name, test));
      const importers = shipped ? await importersOf(app, name) : [];
      // A shipped rule nothing else needs goes with its shipped tests; anything else keeps them all.
      if (shipped && builtInsGate && edited.length === 0 && importers.length === 0) {
        for (const doomed of [path, ...tests.map(([testPath]) => testPath)]) {
          await app.remove(doomed);
          changed.push(doomed);
        }
        continue;
      }
      const lift = liftSeverity(copy);
      if (lift.kind === 'lifted') {
        await app.write(path, lift.source);
        changed.push(path);
      } else if (lift.kind === 'unreadable') {
        skipped.push({
          path,
          reason: `${name} gates as an error from 32.0.0, but ${lift.reason}: remove the severity property in ${path}`,
        });
      }
      if (!shipped) continue;
      // One notice: every edited test's cases moved and every importer repointed, THEN one rm.
      const why: string[] = [];
      const steps: string[] = [];
      if (!builtInsGate) {
        why.push(`a valid ${SHIPPED_GUARD_CONFIG} is needed to make the built-in guard gate`);
        steps.push(`set up ${SHIPPED_GUARD_CONFIG}`);
      }
      if (edited.length > 0) {
        const names = edited.map(([testPath]) => testPath).join(', ');
        why.push(
          `${names} ${edited.length === 1 ? 'holds' : 'hold'} cases no release shipped (in the diff)`,
        );
        steps.push('carry every case to a test of your own');
      }
      if (importers.length > 0) {
        why.push(`${importers.join(', ')} import it`);
        steps.push('repoint each importer off it');
      }
      if (why.length === 0) continue;
      skipped.push({
        path: edited[0]?.[0] ?? path,
        reason: `kept: the rule is the shipped one, run built in once the copy goes, but ${why.join(', and ')} — ${steps.join(', and ')}, then rm ${every}`,
        ...(edited.length === 0
          ? {}
          : {
              diff: edited
                .map(([testPath, test]) =>
                  unifiedDiff(testPath, shippedGuardTest(name) ?? '', test),
                )
                .join('\n'),
            }),
      });
    }
    return { changed, skipped };
  };
