// The major-32 lift of a shipped guard from report-only to gating, one body for every guard that
// moves: a `warning` row goes; a shipped vendored copy goes with its test unless that test holds
// the app's own cases (both kept, reported); an edited copy loses only its `warning` severity
// (`guards-lift-severity.ts`). An `error` or `off` row is the app's own choice and stays.

import {
  parseShippedConfig,
  SHIPPED_GUARD_CONFIG,
  SHIPPED_SEVERITY_FIELD,
  vendoredPath,
} from '../guards-built-in';
import { guardFormHash, sameText, shippedFormSeverity } from '../guards-vendored';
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

/** The codemod body that makes `guards` gate in an app holding a report-only form of any. */
export const liftToError =
  (guards: readonly string[]) =>
  async (app: CodemodApp): Promise<CodemodResult> => {
    const changed: string[] = [];
    const skipped: CodemodResult['skipped'] = [];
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
      // A shipped rule whose tests are all shipped goes with them; a test of the app's keeps all.
      if (shipped && tests.every(([, test]) => shippedTest(name, test))) {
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
          reason: `${name} gates as an error from 32.0.0, but ${lift.reason}: set it to 'error' or delete it in ${path}`,
        });
      }
      if (!shipped) continue;
      const every = [path, ...tests.map(([testPath]) => testPath)].join(' ');
      for (const [testPath, test] of tests) {
        if (shippedTest(name, test)) continue;
        skipped.push({
          path: testPath,
          reason: `kept with ${path}, which it imports: the rule is the shipped one, run built in once the copy goes, but ${testPath} holds a case no release shipped (in the diff) — carry it to a test of your own, then rm ${every}`,
          diff: unifiedDiff(testPath, shippedGuardTest(name) ?? '', test),
        });
      }
    }
    return { changed, skipped };
  };
