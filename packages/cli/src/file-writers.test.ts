// Who has a file open to write, on real processes: a descriptor that was inherited counts, a look at the
// file does not. The `lsof` road is run here as well wherever there is one.

import { afterEach, expect, test } from 'bun:test';
// why: a temp file and its descriptors; Bun ships neither primitive.
import { closeSync, mkdtempSync, openSync, rmSync } from 'node:fs';
// why: the test's scratch root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { fileWriters, lsofWriters, writersIn } from './file-writers';

const dirs: string[] = [];
const fds: number[] = [];
const started: { kill(signal: 'SIGKILL'): void }[] = [];
afterEach(() => {
  for (const child of started.splice(0)) child.kill('SIGKILL');
  for (const fd of fds.splice(0)) closeSync(fd);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const roads = [
  { road: 'as this platform is asked', ask: fileWriters },
  ...(Bun.which('lsof') === null ? [] : [{ road: 'by lsof', ask: lsofWriters }]),
];

test.skipIf(process.platform === 'win32').each(roads)(
  'who inherited the descriptor to write, and no reader: $road',
  async ({ ask }) => {
    const dir = mkdtempSync(join(tmpdir(), 'file-writers-'));
    dirs.push(dir);
    const file = join(dir, "a hold's");
    fds.push(openSync(file, 'wx'), openSync(file, 'r'));
    const [write = 0, read = 0] = fds;
    const child = (fd: number) => {
      // Nothing of its environment: the descriptor alone says whose it is.
      const one = Bun.spawn(['/bin/sleep', '30'], {
        env: {},
        stdio: ['ignore', 'ignore', 'ignore', fd],
        timeout: 25_000,
      });
      started.push(one);
      return one.pid;
    };
    const writer = child(write);
    child(read);
    expect([...(await ask(file))].sort((a, b) => a - b)).toEqual(
      [process.pid, writer].sort((a, b) => a - b),
    );
    expect(await ask(join(dir, 'none'))).toEqual([]);
  },
  30_000,
);

test('a listing of lsof is read by process: each once, and only for an access that writes', () => {
  expect(writersIn('p12\nf3\naw\nf4\nau\np13\nf5\nar\np14\nf6\nau\n')).toEqual([12, 14]);
  expect(writersIn('')).toEqual([]);
});
