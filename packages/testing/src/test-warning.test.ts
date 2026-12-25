// The one line a green test may print: once per fact, on one line whatever it quotes, and read back
// by the gate from a run's output. That a lower package's `fake.*` reaches it is a CHILD's to show.

import { expect, test } from 'bun:test';
// why: Bun ships no temp-directory primitive and no recursive delete.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(); only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { forwardWarning, testWarnings, testWarningsIn } from './test-warning';

const collect = () => {
  const lines: string[] = [];
  return { lines, warn: testWarnings((line) => lines.push(line)) };
};

test('a warning is one line with its fix, printed once however often it is true', () => {
  const { lines, warn } = collect();
  warn({ cause: 'a mock of\n  an earlier test answered', fix: 'mock it here' });
  warn({ cause: 'a mock of\n  an earlier test answered', fix: 'mock it here' });
  warn({ cause: 'another', fix: 'f' });
  expect(lines).toEqual([
    'x test warning: a mock of an earlier test answered — fix: mock it here\n',
    'x test warning: another — fix: f\n',
  ]);
  expect(testWarningsIn(`12 pass\n${lines.join('')}0 fail\n${lines[0]}`)).toEqual([
    'a mock of an earlier test answered — fix: mock it here',
    'another — fix: f',
  ]);
});

test('only a warning about the test, carrying a cause and a fix, is forwarded', () => {
  const { lines, warn } = collect();
  const line = (fields: object): string => JSON.stringify({ level: 'warn', ...fields });
  forwardWarning(line({ msg: 'fake.storage.metadata', cause: 'c', fix: 'f' }), 'warn', warn);
  forwardWarning(line({ msg: 'eval.cases_missing', cause: 'e', fix: 'f' }), 'warn', warn);
  forwardWarning(line({ msg: 'entity.memory.parity', cause: 'm', fix: 'f' }), 'warn', warn);
  forwardWarning(line({ msg: 'entity.text.half_character', cause: 't', fix: 'f' }), 'warn', warn);
  forwardWarning(line({ msg: 'entity.text.other', cause: 'o', fix: 'f' }), 'warn', warn);
  forwardWarning(line({ msg: 'cache.tier.failed', cause: 'c', fix: 'f' }), 'warn', warn);
  forwardWarning(line({ msg: 'fake.storage.metadata', cause: 'no fix' }), 'warn', warn);
  forwardWarning(line({ msg: 'fake.storage.metadata', cause: 'c', fix: 'info' }), 'info', warn);
  forwardWarning('not json fake.', 'warn', warn);
  expect(lines).toEqual([
    'x test warning: c — fix: f\n',
    'x test warning: e — fix: f\n',
    'x test warning: m — fix: f\n',
    'x test warning: t — fix: f\n',
  ]);
});

test.each([undefined, 'error'])(
  'a run with LOG_LEVEL=%s prints it, and no other line',
  async (level) => {
    const dir = await mkdtemp(join(tmpdir(), 'x-test-warning-'));
    try {
      const at = (file: string): string => JSON.stringify(join(import.meta.dir, file));
      await Bun.write(join(dir, 'bunfig.toml'), `[test]\npreload = [${at('quiet-logs.ts')}]\n`);
      await Bun.write(
        join(dir, 'a.test.ts'),
        `import { test } from 'bun:test';
import { logger } from ${at('../../core/src/index.ts')};
test('green', () => {
  logger.warn('other.event', { cause: 'quiet', fix: 'quiet' });
  logger.warn('fake.storage.metadata', { cause: 'the memory disk kept it', fix: 'encode it' });
});
`,
      );
      const { LOG_LEVEL: _ambient, ...env } = process.env;
      const child = Bun.spawn(['bun', 'test', './a.test.ts'], {
        cwd: dir,
        env: { ...env, ...(level === undefined ? {} : { LOG_LEVEL: level }) },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const output = `${await new Response(child.stdout).text()}${await new Response(child.stderr).text()}`;
      expect([await child.exited, testWarningsIn(output)]).toEqual([
        0,
        ['the memory disk kept it — fix: encode it'],
      ]);
      expect(output).not.toContain('quiet');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);
