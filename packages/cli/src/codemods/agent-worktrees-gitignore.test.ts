// The agent-worktrees-gitignore codemod: an app's `.gitignore` gains the line that keeps an agent's
// `.claude/worktrees/` checkout out of git and out of the `lint` step — once, whatever the file's
// last newline — the same line `x new` writes. No `.gitignore` is reported, never created.

import { describe, expect, test } from 'bun:test';
import { names, repoFiles } from '../templates';
import { AGENT_WORKTREES_IGNORE, codemod } from './agent-worktrees-gitignore';
import { memoryCodemodApp } from './codemod';

describe('unit · codemod agent-worktrees-gitignore', () => {
  test('carries 31.54.0, the line `x new` now writes', () => {
    expect(codemod.since).toBe('31.54.0');
    const scaffold = repoFiles(names('shop'), '0.0.0', false).find((f) => f.path === '.gitignore');
    expect(String(scaffold?.contents).split('\n')).toContain(AGENT_WORKTREES_IGNORE);
  });

  test('a .gitignore without it gains it, and a second run changes nothing', async () => {
    const app = memoryCodemodApp({ '.gitignore': 'node_modules/\r\n.x/' });
    expect(await codemod.run(app)).toEqual({ changed: ['.gitignore'], skipped: [] });
    expect(app.files['.gitignore']).toBe(`node_modules/\r\n.x/\r\n${AGENT_WORKTREES_IGNORE}\r\n`);
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
  });

  test('a .gitignore that already ignores the worktrees, or all of .claude/, is left alone', async () => {
    for (const source of [
      '.claude/worktrees/\n',
      '/.claude/worktrees\n',
      '.claude/\n',
      '/.claude\n',
    ]) {
      const app = memoryCodemodApp({ '.gitignore': source });
      expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
      expect(app.files['.gitignore']).toBe(source);
    }
  });

  // Git's last matching line wins: an ignore followed by its negation leaves the worktree visible.
  test('a later negation is not coverage: it is reported, never overridden, the file untouched', async () => {
    for (const [source, negation] of [
      ['/.claude/worktrees/\n!/.claude/worktrees/\n', '!/.claude/worktrees/'],
      ['.claude/worktrees\n!.claude/worktrees/\n', '!.claude/worktrees/'],
      ['.claude/\n!/.claude\n', '!/.claude'],
    ] as const) {
      const app = memoryCodemodApp({ '.gitignore': source });
      const result = await codemod.run(app);
      expect(result.changed).toEqual([]);
      expect(result.skipped).toEqual([
        expect.objectContaining({ path: '.gitignore', diff: `-${negation}` }),
      ]);
      expect(result.skipped[0]?.reason).toContain(negation);
      expect(app.files['.gitignore']).toBe(source);
    }
  });

  test('the effective rule is the last matching line: an ignore after a negation covers', async () => {
    for (const source of [
      '!/.claude/worktrees/\n/.claude/worktrees/\n',
      // `.claude/` stays ignored: the negation names its child, which Git cannot re-include.
      '.claude/\n!.claude/worktrees/\n',
      // The worktrees line still matches the worktrees; the negation only re-includes `.claude`.
      '.claude/worktrees/\n!.claude/\n',
    ]) {
      const app = memoryCodemodApp({ '.gitignore': source });
      expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
      expect(app.files['.gitignore']).toBe(source);
    }
  });

  test('no .gitignore is reported with the line it would add, and none is created', async () => {
    const app = memoryCodemodApp({ 'package.json': '{}' });
    const result = await codemod.run(app);
    expect(result.changed).toEqual([]);
    expect(result.skipped).toEqual([
      expect.objectContaining({ path: '.gitignore', diff: `+${AGENT_WORKTREES_IGNORE}` }),
    ]);
    expect(app.files['.gitignore']).toBeUndefined();
  });
});
