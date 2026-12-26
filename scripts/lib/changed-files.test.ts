// "What changed" is what several checks judge, so a diff git could not make must never read as
// "nothing changed": `vanished-tests.ts --base <typo>` answered ok over a comparison that failed.

import { describe, expect, test } from 'bun:test';
import type { GitRunner } from './base-ref';
import { changedSince, changedSinceBase } from './changed-files';

const SHA = 'a'.repeat(40);

/** A git that answers each command by its subcommand; an absent one fails. */
const git =
  (answers: Readonly<Record<string, string>>): GitRunner =>
  async (command) => {
    const key = command.includes('--diff-filter=A') ? 'added' : (command[1] ?? '');
    const output = answers[key];
    return {
      command,
      code: output === undefined ? 128 : 0,
      ok: output !== undefined,
      output: output ?? 'fatal: bad revision',
      durationMs: 1,
      timedOut: false,
    };
  };

const WHOLE = { 'rev-parse': SHA, 'merge-base': SHA, diff: 'a.ts\nb.ts', added: 'b.ts' };

describe('unit · changedSince', () => {
  test('the diff and the untracked files, each once and sorted', async () => {
    const diff = await changedSince('/repo', 'HEAD^1', git({ ...WHOLE, 'ls-files': 'c.ts\na.ts' }));
    expect(diff).toEqual({
      base: 'HEAD^1',
      via: 'tip',
      changed: ['a.ts', 'b.ts', 'c.ts'],
      added: ['a.ts', 'b.ts', 'c.ts'],
    });
  });

  test('a base git cannot diff against is no base, never an empty change', async () => {
    const diff = await changedSince('/repo', 'no-such-ref', git({ 'ls-files': '' }));
    expect(diff).toEqual({ base: undefined, via: 'none', changed: [], added: [] });
  });

  test('any of the three reads failing is the same answer: part of a diff is no diff', async () => {
    for (const lost of ['diff', 'added', 'ls-files']) {
      const answers = Object.fromEntries(
        Object.entries({ ...WHOLE, 'ls-files': '' }).filter(([name]) => name !== lost),
      );
      expect((await changedSinceBase('/repo', git(answers))).base, lost).toBeUndefined();
    }
    const whole = await changedSinceBase('/repo', git({ ...WHOLE, 'ls-files': '' }));
    expect(whole).toMatchObject({ base: SHA, via: 'merge-base' });
  });
});
