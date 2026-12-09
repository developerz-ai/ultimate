// The markdown reader skips an agent's git worktree: `dot: true` would otherwise read a whole
// second checkout under `.claude/worktrees/` and report another branch's pages as this tree's.

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises'; // why: Bun has no mkdtemp and no recursive remove.
import { tmpdir } from 'node:os'; // why: Bun has no temp-directory lookup.
import { readMarkdown } from './doc-citations';

const roots: string[] = [];
afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

describe('readMarkdown', () => {
  test('reads a dot-directory page but never one inside an agent worktree', async () => {
    const root = await mkdtemp(`${tmpdir()}/doc-citations-`);
    roots.push(root);
    await Bun.write(`${root}/.claude/agents/audit.md`, '# audit\n');
    await Bun.write(`${root}/.claude/worktrees/rel/docs/page.md`, '# other branch\n');
    await Bun.write(`${root}/README.md`, '# here\n');

    const paths = (await readMarkdown(root, '**/*.md')).map((file) => file.path);

    expect(paths).toEqual(['.claude/agents/audit.md', 'README.md']);
  });
});
