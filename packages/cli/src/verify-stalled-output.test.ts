// The file a stopped step's whole output goes to: what is in it, what is cut from it, how large it
// gets and how many of them stay.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory primitive, no directory listing and no way to set a file's time.
import { mkdtemp, readdir, rm, stat, symlink, utimes } from 'node:fs/promises';
// why: Bun exposes no tmpdir(); only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import {
  clipMiddle,
  keepStoppedOutput,
  STOPPED_OUTPUT_CHARS,
  STOPPED_OUTPUT_DIR,
  STOPPED_OUTPUT_KEPT,
} from './verify-stalled-output';

let root = '';
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'x-stopped-output-'));
});
afterAll(() => rm(root, { recursive: true, force: true }));

const run = (text: string, command: readonly string[] = ['bun', 'test', './a.test.ts']) => ({
  command,
  ended: 'stopped after 2.0 s',
  text,
});

const read = (path: string): Promise<string> => Bun.file(join(root, path)).text();

describe('keepStoppedOutput', () => {
  test('keeps every run whole, each under its command and how it ended', async () => {
    const long = `${'(pass) one [1ms]\n'.repeat(2_000)}(fail) the last one`;
    const kept = await keepStoppedOutput({
      root,
      step: 'contract-diff',
      runId: '0a1b2c3d',
      runs: [run(long), run('\nb.test.ts:', ['bun', 'test', './b.test.ts', '--token', 'argv-1'])],
    });
    expect(kept).toEqual({ path: `${STOPPED_OUTPUT_DIR}/contract-diff-0a1b2c3d.log` });
    expect(await read(`${STOPPED_OUTPUT_DIR}/contract-diff-0a1b2c3d.log`)).toBe(
      `$ bun test ./a.test.ts   # stopped after 2.0 s\n${long}\n\n$ bun test ./b.test.ts --token [redacted]   # stopped after 2.0 s\n\nb.test.ts:\n`,
    );
  });

  // What a test prints is not only credentials: rows, names, whole responses.
  test.skipIf(process.platform === 'win32')(
    'only the owner may read it, and it is never written through what is there already',
    async () => {
      const own = await mkdtemp(join(root, 'mode-'));
      const input = { root: own, step: 'live', runId: '0a1b2c3d', runs: [run('row 1: Ada')] };
      const before = process.umask(0o022);
      try {
        expect(await keepStoppedOutput(input)).toMatchObject({ path: expect.any(String) });
      } finally {
        process.umask(before);
      }
      const dir = join(own, STOPPED_OUTPUT_DIR);
      expect((await stat(join(dir, 'live-0a1b2c3d.log'))).mode & 0o777).toBe(0o600);
      await Bun.write(join(own, 'mine.txt'), 'mine');
      await symlink(join(own, 'mine.txt'), join(dir, 'unit-0a1b2c3d.log'));
      expect(await keepStoppedOutput({ ...input, step: 'unit' })).toEqual({
        notKept: expect.stringContaining('EEXIST'),
      });
      expect(await Bun.file(join(own, 'mine.txt')).text()).toBe('mine');
    },
  );

  test('cuts credentials as the shown tail does', async () => {
    const text = 'dial postgres://u:line-secret-2@db/x\nAPI_KEY=sk-live-123 next';
    await keepStoppedOutput({ root, step: 'live', runId: '0a1b2c3d', runs: [run(text)] });
    const kept = await read(`${STOPPED_OUTPUT_DIR}/live-0a1b2c3d.log`);
    expect(kept).toContain('dial postgres://u:[redacted]@db/x\nAPI_KEY=[redacted]');
    expect(kept).not.toMatch(/line-secret-2|sk-live-123| next/);
  });

  test('of a command with a credential in a text it keeps none, though nothing there says whose it is', async () => {
    const command = ['sh', '-c', 'tool --token alpha-1'];
    await keepStoppedOutput({
      root,
      step: 'job',
      runId: '1a1b2c3d',
      runs: [run('alpha-1', command)],
    });
    const kept = await read(`${STOPPED_OUTPUT_DIR}/job-1a1b2c3d.log`);
    expect(kept).toStartWith(
      '$ sh -c tool --token [redacted]   # stopped after 2.0 s\n[not shown: ',
    );
    expect(kept).not.toContain('alpha-1');
  });

  test('a value that goes on below ends the output there, with one line and no gap', async () => {
    const runs = [run('password="a\nb\nc"\nd'), run('two')];
    await keepStoppedOutput({ root, step: 'job', runId: '2a1b2c3d', runs });
    expect(await read(`${STOPPED_OUTPUT_DIR}/job-2a1b2c3d.log`)).toMatch(
      /2\.0 s\npassword=\[redacted\]\n\[the rest .*\]\n\n\$ .* s\ntwo\n$/,
    );
  });

  test('a credential of many lines is cut before the middle goes, not half of it after', async () => {
    const body = Array.from({ length: 400 }, (_, at) => `key-line-${String(at)}`).join('\n');
    const filler = 'said\n'.repeat(STOPPED_OUTPUT_CHARS / 10);
    // Its first lines are in the half that stays, the rest and its closing line are not.
    const key = `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----`;
    const text = `${filler.slice(0, -200)}${key}\n${filler}${filler}the end`;
    const input = { root, step: 'e2e', runId: '0a1b2c3d', runs: [run(text)] };
    expect(await keepStoppedOutput(input)).toMatchObject({ clipped: true });
    const kept = await read(`${STOPPED_OUTPUT_DIR}/e2e-0a1b2c3d.log`);
    expect(kept).not.toContain('key-line-');
    expect(kept).toEndWith('the end\n');
  });

  test('a step whose children printed nothing leaves no file', async () => {
    const input = { root, step: 'lint', runId: '0a1b2c3d' };
    expect(await keepStoppedOutput({ ...input, runs: [] })).toBeUndefined();
    expect(await keepStoppedOutput({ ...input, runs: [run('\n')] })).toBeUndefined();
    expect(await Bun.file(join(root, STOPPED_OUTPUT_DIR, 'lint-0a1b2c3d.log')).exists()).toBe(
      false,
    );
  });

  test('the newest ten stay, and a file that is none of these is not touched', async () => {
    const own = await mkdtemp(join(root, 'many-'));
    const dir = join(own, STOPPED_OUTPUT_DIR);
    await Bun.write(join(dir, 'notes.txt'), 'mine');
    for (let at = 0; at < STOPPED_OUTPUT_KEPT + 3; at += 1) {
      const name = `unit-${String(at).padStart(8, '0')}.log`;
      await Bun.write(join(dir, name), 'old');
      await utimes(join(dir, name), at, at);
    }
    await keepStoppedOutput({ root: own, step: 'e2e', runId: 'ffffffff', runs: [run('new')] });
    const left = (await readdir(dir)).sort();
    expect(left).toHaveLength(STOPPED_OUTPUT_KEPT + 1);
    expect(left.slice(0, 2)).toEqual(['e2e-ffffffff.log', 'notes.txt']);
    expect(left[2]).toBe('unit-00000004.log');
  });

  test('a place that cannot be written is a reason, not a throw', async () => {
    const file = join(root, 'a-file');
    await Bun.write(file, '');
    const kept = await keepStoppedOutput({
      root: file,
      step: 'unit',
      runId: '0a1b2c3d',
      runs: [run('text')],
    });
    expect(kept).toEqual({ notKept: expect.stringMatching(/\S/) });
  });
});

describe('the size', () => {
  test('past the limit the middle goes, whole lines of it, and how much is said', async () => {
    const lines = Array.from({ length: 1_000 }, (_, at) => `line ${String(at)}`);
    const text = lines.join('\n');
    const cut = clipMiddle(text, 1_000);
    expect(cut.length).toBeLessThan(1_200);
    const [head = '', said = '', tail = ''] = cut.split(/^(\[….*…\])$/m);
    const kept = [...head.trimEnd().split('\n'), ...tail.trimStart().split('\n')];
    expect(kept.every((line) => lines.includes(line))).toBe(true);
    expect([kept[0], kept.at(-1)]).toEqual(['line 0', 'line 999']);
    const left = text.length - head.length - (tail.length - 1);
    expect(said).toContain(`${String(left)} characters left out`);
    expect(clipMiddle(text, text.length)).toBe(text);
    // One line larger than the file: none of it, never a part that a secret could start in.
    expect(clipMiddle('x'.repeat(5_000), 1_000)).not.toContain('x');

    const long = `${'said\n'.repeat(STOPPED_OUTPUT_CHARS / 4)}${text}`;
    await keepStoppedOutput({ root, step: 'job', runId: '0a1b2c3d', runs: [run(long)] });
    const file = await read(`${STOPPED_OUTPUT_DIR}/job-0a1b2c3d.log`);
    expect(file.length).toBeWithin(STOPPED_OUTPUT_CHARS / 2, STOPPED_OUTPUT_CHARS + 200);
    expect(file).toEndWith('line 999\n');
  });
});
