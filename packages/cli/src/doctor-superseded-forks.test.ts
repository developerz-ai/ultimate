// The fork row: an app's fork of a shipped guard is offered for deletion only when both find
// nothing on this tree; one still finding something, or that cannot be run, is left out.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory primitive and no recursive delete.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(); only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { SUPERSEDED_WORKAROUND, supersededFindings } from './doctor-superseded';
import { forkedGuardFinding, retirableForks } from './doctor-superseded-forks';
import { fixProblem } from './error-contract';
import { SHIPPED_GUARD_CONFIG } from './guards-built-in';

const FORK = 'guards/app-native-confirm.ts';
const TEST = 'guards/app-native-confirm.test.ts';
/** What the shipped rule refuses, in a file the fork skips. */
const HIT = { 'apps/web/app/a/a.island.tsx': "if (window.confirm('sure?')) go();\n" };
const guard = (body: string): string =>
  `export const guard = { summary: 'the fork', check: async () => ${body} };\n`;
const OFF = JSON.stringify({ severity: { 'native-confirm': 'off', 'raw-fetch': 'off' } });

const roots: string[] = [];
afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

async function app(files: Readonly<Record<string, string>>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'x-forks-'));
  roots.push(root);
  const all = { 'app.config.ts': 'export {};\n', [SHIPPED_GUARD_CONFIG]: OFF, ...files };
  for (const [path, text] of Object.entries(all)) await Bun.write(join(root, path), text);
  return root;
}
const names = async (files: Readonly<Record<string, string>>): Promise<readonly string[]> =>
  (await retirableForks(await app(files))).map((fork) => fork.name);

describe('unit · guard forks the shipped guard can take over from', () => {
  test('each is named in one warning, with the command that deletes it and its test', async () => {
    const root = await app({
      [FORK]: guard('[]'),
      [TEST]: '',
      'guards/app-raw-fetch.ts': guard('[]'),
      'guards/app-house-rule.ts': guard('[]'),
    });
    const [finding, ...rest] = await supersededFindings(root);
    expect(rest).toEqual([]);
    expect(finding?.code).toBe(SUPERSEDED_WORKAROUND);
    expect(finding?.cause).toEndWith(': native-confirm, raw-fetch');
    expect(finding?.fix).toStartWith(`git rm ${FORK} ${TEST} guards/app-raw-fetch.ts   # `);
    expect(finding?.at).toBe(FORK);
    expect(fixProblem(finding?.fix ?? '')).toBeUndefined();
  });

  test('a finding of the shipped guard keeps the fork, until an allow row excuses it', async () => {
    const files = { [FORK]: guard('[]'), ...HIT };
    expect(await names(files)).toEqual([]);
    const allow = { 'native-confirm': [{ glob: 'apps/web/app/a/**', why: 'a kiosk' }] };
    const severity = { 'native-confirm': 'off' };
    const allowed = JSON.stringify({ severity, allow });
    expect(await names({ ...files, [SHIPPED_GUARD_CONFIG]: allowed })).toEqual(['native-confirm']);
  });

  test('a fork that finds something holds a rule of its own', async () => {
    expect(await names({ [FORK]: guard("[{ code: 'X_OWN', cause: 'c', fix: 'f' }]") })).toEqual([]);
  });

  test('a fork that cannot be run is never offered', async () => {
    for (const source of [
      "import './absent';\n",
      'export const guard = 1;\n',
      guard("Promise.reject('no')"),
      guard("'clean'"),
    ]) {
      expect([source, await names({ [FORK]: source })]).toEqual([source, []]);
    }
  });

  test('an app with no fork is no finding', async () => {
    expect(await names({ 'guards/app-house-rule.ts': guard('[]') })).toEqual([]);
    expect(forkedGuardFinding([])).toBeUndefined();
  });
});
