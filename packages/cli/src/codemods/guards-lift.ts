// The major-32 lift of a shipped guard from report-only to gating in an app that predates it — one
// body for every guard that moves (`motion-guards-error`, `repo-unbounded-error`): a `warning` row
// goes, a vendored copy a release shipped is deleted with its test, an edited one loses only the
// report-only line. An `error` or `off` row is the app's own choice and stays.

import {
  parseShippedConfig,
  SHIPPED_GUARD_CONFIG,
  SHIPPED_SEVERITY_FIELD,
  vendoredPath,
} from '../guards-built-in';
import { guardFormHash, shippedFormSeverity } from '../guards-vendored';
import { RELEASED_GUARD_TEST_FORMS } from '../templates/guard-released-forms';
import type { CodemodApp, CodemodResult } from './codemod';

const SEVERITY_LINE = /^\s*severity:\s*'warning',\s*\n/m;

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
      if (shippedFormSeverity(name, copy) !== undefined) {
        await app.remove(path);
        changed.push(path);
        const testPath = `guards/${name}.test.ts`;
        const test = await app.read(testPath);
        if (test === undefined) continue;
        await app.remove(testPath);
        changed.push(testPath);
        // Hashes of public template text, never a secret: a set lookup is the right comparison.
        const known = new Set(
          Object.hasOwn(RELEASED_GUARD_TEST_FORMS, name) ? RELEASED_GUARD_TEST_FORMS[name] : [],
        );
        if (!known.has(guardFormHash(test))) {
          skipped.push({
            path: testPath,
            reason: `deleted with its rule, which is the shipped one and tested by the framework now; a case you added is gone — carry it to a test of your own`,
          });
        }
      } else if (SEVERITY_LINE.test(copy)) {
        await app.write(path, copy.replace(SEVERITY_LINE, ''));
        changed.push(path);
      }
    }
    return { changed, skipped };
  };
