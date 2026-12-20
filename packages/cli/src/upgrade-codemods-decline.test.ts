// `x upgrade codemods --decline <id> --why <reason>`: the rows that settle a codemod's offer are
// written for the author, offer included — never hand-computed (#1771, #1806).

import { afterEach, describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory or recursive-remove primitive.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import { isUltimateError } from '@ultimat3/core';
import type { Codemod } from './codemods/codemod';
import { runCodemods } from './codemods/engine';
import { fsCodemodApp } from './codemods/engine-fs';
import { declineCodemod } from './upgrade-codemods-decline';
import { CODEMODS_DECLINED_FIELD, declining, readDeclined } from './upgrade-codemods-declined';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const app = async (files: Record<string, string>): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'x-upgrade-decline-'));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) await Bun.write(join(root, path), text);
  return root;
};

/** Like `agents-md-budget-promoted`: rewrites `x.verify.json` itself, whole. */
const budget: Codemod = {
  id: 'budget',
  since: '1.0.0',
  summary: 'raise the budget',
  async run(app) {
    const text = await app.read('x.verify.json');
    if (text === undefined) return { changed: [], skipped: [] };
    const floor = JSON.parse(text) as Record<string, unknown>;
    if (floor['agentsMdMaxBytes'] !== 13120) return { changed: [], skipped: [] };
    await app.write(
      'x.verify.json',
      `${JSON.stringify({ ...floor, agentsMdMaxBytes: 13740 }, null, 2)}\n`,
    );
    return { changed: ['x.verify.json'], skipped: [] };
  },
};

const pending = async (root: string, codemods: readonly Codemod[]) => {
  const rows = readDeclined(await Bun.file(join(root, 'x.verify.json')).text()).rows;
  const report = await runCodemods({
    app: fsCodemodApp(root),
    codemods: declining(codemods, rows),
    from: '0.0.0',
    to: '1.0.0',
    dryRun: true,
  });
  return report.applied.flatMap((one) => one.changed);
};

describe('unit · declineCodemod', () => {
  test('a kept 13120 budget, declined, is pending no more — the decline is in the file it edits', async () => {
    const root = await app({ 'x.verify.json': '{"steps":["unit"],"agentsMdMaxBytes":13120}' });
    expect(await pending(root, [budget])).toEqual(['x.verify.json']);
    const rows = await declineCodemod({
      root,
      codemods: [budget],
      id: 'budget',
      why: 'CLAUDE.md is 12,434 B; 13,120 is ours',
      to: '1.0.0',
    });
    expect(rows.map((row) => row.path)).toEqual(['x.verify.json']);
    expect(await pending(root, [budget])).toEqual([]);
    const floor = await Bun.file(join(root, 'x.verify.json')).json();
    expect(floor.agentsMdMaxBytes).toBe(13120);
    expect(floor[CODEMODS_DECLINED_FIELD][0].why).toBe('CLAUDE.md is 12,434 B; 13,120 is ours');
  });

  test('declining again replaces the codemod own rows, and keeps every other', async () => {
    const other = { codemod: 'other', path: 'README.md', offer: 'abc', why: 'ours' };
    const root = await app({
      'x.verify.json': JSON.stringify({
        agentsMdMaxBytes: 13120,
        [CODEMODS_DECLINED_FIELD]: [other],
      }),
    });
    const input = { root, codemods: [budget], id: 'budget', why: 'kept', to: '1.0.0' };
    await declineCodemod(input);
    await declineCodemod({ ...input, why: 'kept, still' });
    const rows = readDeclined(await Bun.file(join(root, 'x.verify.json')).text()).rows;
    expect(rows.map((row) => [row.codemod, row.why])).toEqual([
      ['other', 'ours'],
      ['budget', 'kept, still'],
    ]);
  });

  test('a dry run returns the rows and writes nothing', async () => {
    const text = '{"agentsMdMaxBytes":13120}';
    const root = await app({ 'x.verify.json': text });
    const input = { root, codemods: [budget], id: 'budget', why: 'kept', to: '1.0.0' };
    const rows = await declineCodemod({ ...input, dryRun: true });
    expect(rows.map((row) => row.path)).toEqual(['x.verify.json']);
    expect(await Bun.file(join(root, 'x.verify.json')).text()).toBe(text);
  });

  test('runs no codemod after the one declined', async () => {
    const root = await app({ 'x.verify.json': '{"agentsMdMaxBytes":13120}' });
    let later = 0;
    const after: Codemod = {
      id: 'zz-later',
      since: '1.0.0',
      summary: 'later',
      async run() {
        later += 1;
        return { changed: [], skipped: [] };
      },
    };
    await declineCodemod({
      root,
      codemods: [budget, after],
      id: 'budget',
      why: 'kept',
      to: '1.0.0',
    });
    expect(later).toBe(0);
  });

  const refusals: Record<string, { id: string; why: string; floor: string }> = {
    'an unknown codemod': { id: 'nope', why: 'kept', floor: '{"agentsMdMaxBytes":13120}' },
    'no reason': { id: 'budget', why: '  ', floor: '{"agentsMdMaxBytes":13120}' },
    'a codemod that owes nothing': { id: 'budget', why: 'kept', floor: '{"agentsMdMaxBytes":1}' },
    'a malformed row of another codemod, which a rewrite would drop': {
      id: 'budget',
      why: 'kept',
      floor: `{"agentsMdMaxBytes":13120,"${CODEMODS_DECLINED_FIELD}":[{"codemod":"other"}]}`,
    },
  };
  for (const [name, input] of Object.entries(refusals)) {
    test(`refuses ${name}, writing nothing`, async () => {
      const root = await app({ 'x.verify.json': input.floor });
      try {
        await declineCodemod({
          root,
          codemods: [budget],
          id: input.id,
          why: input.why,
          to: '1.0.0',
        });
        expect.unreachable('declineCodemod accepted it');
      } catch (error) {
        expect(isUltimateError(error) && error.code).toBe('X_CLI_BAD_FLAG');
      }
      expect(await Bun.file(join(root, 'x.verify.json')).text()).toBe(input.floor);
    });
  }

  test('waits for no hop: a live x upgrade holding the app lock refuses, writing nothing', async () => {
    const text = '{"agentsMdMaxBytes":13120}';
    const root = await app({
      'x.verify.json': text,
      '.x/upgrade.lock': JSON.stringify({ pid: process.pid, startedAt: '' }),
    });
    try {
      await declineCodemod({ root, codemods: [budget], id: 'budget', why: 'kept', to: '1.0.0' });
      expect.unreachable('declineCodemod wrote beside a live hop');
    } catch (error) {
      expect(isUltimateError(error) && error.code).toBe('X_UPGRADE_LOCKED');
    }
    expect(await Bun.file(join(root, 'x.verify.json')).text()).toBe(text);
  });
});
