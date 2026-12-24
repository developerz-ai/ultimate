// The major-32 lift of a shipped guard from report-only to gating, one body for all that move: a
// `warning` row goes, a shipped copy goes with its tests, an edited copy loses only its `warning`
// (`guards-lift-severity.ts`). Kept and reported: a copy with the app's own cases or an importer,
// and a rows file that does not parse. An `error` or `off` row is the app's and stays.

import { isJsonObject } from '@ultimat3/core';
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
import { appLineWidth } from './filtered-write-chain-ast';
import { guardScripts, scriptsReferencingGuard } from './guard-project-scripts';
import { guardAliases, referencesGuard } from './guards-lift-imports';
import { liftSeverity } from './guards-lift-severity';
import { printJson } from './json-layout';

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
  // Parsed above, so this cannot throw; every other key (`allow`) is the app's and rides through.
  const payload: unknown = JSON.parse(text ?? '');
  const held = isJsonObject(payload) ? payload : {};
  const next = { ...held, [SHIPPED_SEVERITY_FIELD]: Object.fromEntries(kept) };
  return printJson(next, await appLineWidth(app));
}

/** Whether a companion test is one a release wrote, so it holds no case of the app's. */
export function shippedTest(name: string, test: string): boolean {
  if (sameText(test, shippedGuardTest(name) ?? '')) return true;
  // Hashes of public template text, never a secret: a set lookup is the right comparison.
  const known = Object.hasOwn(RELEASED_GUARD_TEST_FORMS, name)
    ? RELEASED_GUARD_TEST_FORMS[name]
    : [];
  const form = guardFormHash(test);
  return (known ?? []).some((released) => released === form);
}

/**
 * Every app source besides the guard's own companions that imports `guards/<name>`.
 * Root scripts and tests can use the guard just like workspace source does.
 */
export async function importersOf(
  app: CodemodApp,
  name: string,
  aliases: Awaited<ReturnType<typeof guardAliases>>['aliases'],
): Promise<readonly string[]> {
  const target = `guards/${name}`;
  const own = new Set([`${target}.ts`, `${target}.tsx`, `${target}.test.ts`, `${target}.test.tsx`]);
  const candidates = (await app.glob('**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}')).filter(
    (path) => !own.has(path) && !path.split('/').includes('node_modules'),
  );
  const found: string[] = [];
  for (const path of [...new Set(candidates)].sort()) {
    const source = (await app.read(path)) ?? '';
    if (referencesGuard(path, source, target, aliases)) found.push(path);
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
    const problems = shippedConfig === undefined ? [] : parseShippedConfig(shippedConfig).problems;
    if (problems.length > 0) {
      skipped.push({
        path: SHIPPED_GUARD_CONFIG,
        reason: `${SHIPPED_GUARD_CONFIG} does not parse (${problems.join('; ')}), so a "warning" row for ${guards.join(', ')} was not looked for: fix it, then x upgrade again`,
      });
    }
    const builtInsGate = shippedConfig !== undefined && problems.length === 0;
    const rows = await dropWarningRows(app, guards);
    if (rows !== undefined) {
      await app.write(SHIPPED_GUARD_CONFIG, rows);
      changed.push(SHIPPED_GUARD_CONFIG);
    }
    const held = await app.glob('guards/*.{ts,tsx}');
    let aliases: Awaited<ReturnType<typeof guardAliases>> | undefined;
    let scripts: Awaited<ReturnType<typeof guardScripts>> | undefined;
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
      let importers: readonly string[] = [];
      if (shipped) {
        scripts ??= await guardScripts(app);
        aliases ??= await guardAliases(app, scripts.scripts);
        importers = await importersOf(app, name, aliases.aliases);
      }
      // A shipped rule nothing else needs goes with its shipped tests; anything else keeps them all.
      const uncertain = [...(aliases?.uncertain ?? []), ...(scripts?.unreadable ?? [])];
      const scriptRefs = scriptsReferencingGuard(scripts?.scripts ?? [], name);
      if (
        shipped &&
        builtInsGate &&
        edited.length === 0 &&
        importers.length === 0 &&
        scriptRefs.length === 0 &&
        uncertain.length === 0
      ) {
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
      if (scriptRefs.length > 0) {
        why.push(`${scriptRefs.join(', ')} select the guard or its test`);
        steps.push('update the scripts');
      }
      if (uncertain.length > 0) {
        why.push(`alias settings could not be resolved for ${uncertain.join(', ')}`);
        steps.push('resolve the TypeScript aliases and verify the copy has no importers');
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
