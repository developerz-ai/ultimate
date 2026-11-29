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

/** Whether the companion test is one a release wrote: absent counts, it holds no case of the app's. */
function shippedTest(name: string, test: string | undefined): boolean {
  if (test === undefined || sameText(test, shippedGuardTest(name) ?? '')) return true;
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
      const testPath = `guards/${name}.test.ts`;
      const test = await app.read(testPath);
      // Both files judged before either goes: a shipped rule with a test of the app's own keeps both.
      if (shippedFormSeverity(name, copy) !== undefined && shippedTest(name, test)) {
        await app.remove(path);
        changed.push(path);
        if (test !== undefined) {
          await app.remove(testPath);
          changed.push(testPath);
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
      if (test !== undefined && shippedFormSeverity(name, copy) !== undefined) {
        skipped.push({
          path: testPath,
          reason: `kept with ${path}, which it imports: the rule is the shipped one, run built in once the copy goes, but ${testPath} holds a case no release shipped (in the diff) — carry it to a test of your own, then rm ${path} ${testPath}`,
          diff: unifiedDiff(testPath, shippedGuardTest(name) ?? '', test),
        });
      }
    }
    return { changed, skipped };
  };
