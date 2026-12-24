// `readBreakingPlan` over a real git checkout and a wiki page of its own: which files each entry is
// tied to, read in one search, and what the plan says when that search could not run or had no
// name to look for.

import { afterEach, describe, expect, test } from 'bun:test';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { fixture, removeFixtures } from './cmd-upgrade-fixture';
import type { Runner } from './exec';
import { exec } from './exec';
import { msg } from './messages';
import type { BreakingPlan } from './upgrade-breaking-plan-read';
import { readBreakingPlan, withPlan } from './upgrade-breaking-plan-read';
import type { UpgradeHop } from './upgrade-plan';
import { sectionFor } from './upgrade-plan';

afterEach(removeFixtures);

const section = sectionFor(32);
const hops: readonly UpgradeHop[] = [
  { from: '31.49.0', to: '32.1.1', next: null, atTarget: true, section },
];

const PAGE = [
  `## ${section.title}`,
  '',
  '### Entry by entry',
  '',
  '| # | Surface | Costs you an edit if |',
  '|---|---|---|',
  '| 1 | `updateWhere` (`@ultimat3/entity`) | you call it |',
  '| 2 | `deleteWhere` / `recountSql` | you call either |',
  '| 3 | `.all()` (`@ultimat3/entity`) | a read relied on its first page |',
  '',
].join('\n');

const APP: Readonly<Record<string, string>> = {
  'apps/web/api/a.ts': 'await db.posts.updateWhere({ id }, { title });\n',
  'apps/web/api/c.ts': 'await db.posts.deleteWhere({ id });\nconst rows = await db.posts.all();\n',
};

async function plan(
  runner: Runner = exec,
  files: Readonly<Record<string, string>> = APP,
): Promise<BreakingPlan> {
  const root = await fixture(files);
  const wikiDir = join(root, 'wiki-shipped');
  await Bun.write(join(wikiDir, 'Upgrading.md'), PAGE);
  return readBreakingPlan({ runner, root, hops, wikiDir, codemods: [] });
}

const entry = (read: BreakingPlan, n: number) => read.entries?.find((one) => one.entry === n);

describe('readBreakingPlan · the files each entry is tied to', () => {
  test('each entry is tied to the tracked files spelling its names', async () => {
    const read = await plan();
    expect(entry(read, 1)?.files).toEqual(['apps/web/api/a.ts']);
    expect(entry(read, 2)?.files).toEqual(['apps/web/api/c.ts']);
  });

  // `git grep` C-quotes a path holding a tab unless asked for NUL-delimited output. POSIX only:
  // Windows refuses a tab in a file name, so there is no such path to write there.
  test.skipIf(process.platform === 'win32')(
    'a tracked path holding a tab comes back as the path itself',
    async () => {
      const tabbed = { 'apps/web/api/a\tb.ts': APP['apps/web/api/a.ts'] ?? '' };
      const read = await plan(exec, tabbed);
      expect(entry(read, 1)?.files).toEqual(['apps/web/api/a\tb.ts']);
    },
  );

  // `git grep` says `Binary file a.bin matches` on a line with no NUL: read on, it prefixed the next path.
  test('a tracked binary spelling a name is not listed, and corrupts no path after it', async () => {
    const read = await plan(exec, { ...APP, 'apps/web/a.bin': '\0updateWhere\0' });
    expect(entry(read, 1)?.files).toEqual(['apps/web/api/a.ts']);
  });

  test('one git grep answers every entry: the tree is walked once, not once per entry', async () => {
    const greps: (readonly string[])[] = [];
    const counting: Runner = (command, options) => {
      if (command[1] === 'grep') greps.push(command);
      return exec(command, options);
    };
    const read = await plan(counting);
    expect(greps).toHaveLength(1);
    expect(entry(read, 2)?.terms).toEqual(['deleteWhere', 'recountSql']);
  });

  // `.all()` yields no name an app spells without `Promise.all` matching too: never "no file".
  test('an entry with no name to search for is not searched, and says so', async () => {
    const read = await plan();
    expect([entry(read, 3)?.terms, entry(read, 3)?.files]).toEqual([[], null]);
    const lines = withPlan({ ok: true, command: 'upgrade', summary: '' }, read).lines ?? [];
    expect(lines.find((line) => line.startsWith('entry 3'))).toContain(
      msg('cli.upgrade.plan.notSearched'),
    );
  });

  test('a git grep that fails leaves the files unknown, and the line says the search failed', async () => {
    const failing: Runner = async (command, options) =>
      command[1] === 'grep'
        ? { command, code: 128, ok: false, stdout: '', stderr: 'fatal', durationMs: 1 }
        : exec(command, options);
    const read = await plan(failing);
    expect(entry(read, 1)?.files).toBeNull();
    const lines = withPlan({ ok: true, command: 'upgrade', summary: '' }, read).lines ?? [];
    const first = lines.find((line) => line.startsWith('entry 1')) ?? '';
    expect(first).toContain(msg('cli.upgrade.plan.searchFailed'));
    expect(first).not.toContain(msg('cli.upgrade.plan.noFiles'));
  });
});
