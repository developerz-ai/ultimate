// `--cookie-file <path|->`: the cookies of `--cookie`, from a file or standard input, so a session
// never sits in the process list. Refusals happen before anything boots and never print a value.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun has no chmod, mkdtemp, rename, recursive remove, symlink, open or read by descriptor.
import {
  chmodSync,
  closeSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { REQUIRED_BUN } from './app-root';
import { fakeShotDriver } from './browser-launcher-fake-fixture';
import type { ShotDriver, ShotSessionInit } from './browser-launcher-port';
import { runShotCommand, shotCommand } from './cmd-shot';
import { DEV_LOCK_FILE } from './dev-lock';
import { parseArgs } from './parse';
import {
  aclListing,
  lsShowsAcl,
  MAX_COOKIE_BYTES,
  parseCookieLines,
  readCapped,
  readCookieSources,
  readFdCapped,
} from './shot-cookie-file';

const dir = mkdtempSync(join(tmpdir(), 'x-shot-cookie-file-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const SECRET = 'S3cr3t-session-value';
const fileWith = (name: string, text: string, mode = 0o600): string => {
  const path = join(dir, name);
  writeFileSync(path, text);
  chmodSync(path, mode);
  return path;
};
const noStdin = {
  readStdin: () => Promise.reject(new Error('stdin was read')),
  readFile: (fd: number) => readFileSync(fd, 'utf8'),
  hasAcl: () => false,
};
/** Counts each read of a file's content, so a refusal can prove it read none. */
const countingReads = () => {
  const io = {
    reads: 0,
    readStdin: noStdin.readStdin,
    hasAcl: noStdin.hasAcl,
    readFile: (fd: number) => {
      io.reads += 1;
      return readFileSync(fd, 'utf8');
    },
  };
  return io;
};
const FILE_FIX = 'x shot / --cookie-file f   # one name=value per line in that file';

const thrownBy = async (run: () => Promise<unknown>): Promise<Record<string, unknown>> => {
  try {
    await run();
  } catch (error) {
    return error as unknown as Record<string, unknown>;
  }
  return expect.unreachable('expected a refusal');
};

describe('unit · readCookieSources', () => {
  test('absent is the --cookie pairs alone, and --cookie-file is additive to them', async () => {
    expect(await readCookieSources({ cookie: 'a=1', file: undefined }, noStdin)).toEqual([
      { name: 'a', value: '1' },
    ]);
    const path = fileWith('both.txt', `# session\n\n__Host-session=${SECRET}\r\nb=2\n`);
    expect(await readCookieSources({ cookie: 'a=1', file: path }, noStdin)).toEqual([
      { name: 'a', value: '1' },
      { name: '__Host-session', value: SECRET },
      { name: 'b', value: '2' },
    ]);
  });

  test('"-" reads standard input, once, and never a file', async () => {
    let reads = 0;
    const pairs = await readCookieSources(
      { cookie: undefined, file: '-' },
      {
        readStdin: async () => {
          reads += 1;
          return `s=${SECRET}\n`;
        },
        readFile: () => expect.unreachable('a file was read'),
        hasAcl: () => expect.unreachable('a file was checked'),
      },
    );
    expect(pairs).toEqual([{ name: 's', value: SECRET }]);
    expect(reads).toBe(1);
  });

  test('a file group or other can read is refused with the chmod, before it is read', async () => {
    for (const mode of [0o644, 0o640, 0o604]) {
      const path = fileWith(`open-${mode.toString(8)}.txt`, `s=${SECRET}\n`, mode);
      const io = countingReads();
      const error = await thrownBy(() => readCookieSources({ cookie: undefined, file: path }, io));
      expect(error['code']).toBe('X_CLI_BAD_FLAG');
      expect(String(error['fix'])).toBe(`chmod 600 -- ${path}`); // a plain path needs no quoting
      expect(JSON.stringify(error)).not.toContain(SECRET);
      expect(io.reads).toBe(0);
    }
  });

  test('a path that starts with "-" is not read as an option by the chmod fix', async () => {
    const path = fileWith('-R', `s=${SECRET}\n`, 0o644);
    const error = await thrownBy(() => readCookieSources({ cookie: undefined, file: path }));
    expect(String(error['fix'])).toBe(`chmod 600 -- ${path}`);
  });

  test('a FIFO is refused as not a regular file instead of blocking on a writer', async () => {
    const path = join(dir, 'pipe');
    expect(Bun.spawnSync(['mkfifo', '-m', '600', path], { timeout: 10_000 }).exitCode).toBe(0);
    const io = countingReads();
    const error = await thrownBy(() => readCookieSources({ cookie: undefined, file: path }, io));
    expect(error['code']).toBe('X_CLI_BAD_FLAG');
    expect(String(error['cause'])).toContain('is not a regular file');
    expect(io.reads).toBe(0);
  });

  test('a file over the cap is refused by its size, before it is read', async () => {
    const path = fileWith('huge.txt', 'a'.repeat(MAX_COOKIE_BYTES + 1));
    const io = countingReads();
    const error = await thrownBy(() => readCookieSources({ cookie: undefined, file: path }, io));
    expect(error['code']).toBe('X_CLI_BAD_FLAG');
    expect(String(error['cause'])).toContain(`over ${String(MAX_COOKIE_BYTES)} bytes`);
    expect(io.reads).toBe(0);
  });

  test('standard input is read in chunks and refused once it passes the cap', async () => {
    const streamOf = (...chunks: Uint8Array[]) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          controller.close();
        },
      });
    const euro = new TextEncoder().encode('s=\u20ac\n');
    // A character split across two chunks still decodes whole.
    expect(await readCapped(streamOf(euro.slice(0, 3), euro.slice(3)))).toBe('s=\u20ac\n');
    const half = new Uint8Array(MAX_COOKIE_BYTES / 2 + 1);
    const error = await thrownBy(() => readCapped(streamOf(half, half)));
    expect(error['code']).toBe('X_CLI_BAD_FLAG');
    expect(String(error['cause'])).toContain('standard input is over');
  });

  test('a file with an access list is refused, since its mode bits do not tell who reads it', async () => {
    const path = fileWith('acl.txt', `s=${SECRET}\n`);
    const io = { ...countingReads(), hasAcl: (checked: string) => checked === path };
    const error = await thrownBy(() => readCookieSources({ cookie: undefined, file: path }, io));
    expect(error['code']).toBe('X_CLI_BAD_FLAG');
    expect(String(error['cause'])).toContain('access list');
    expect(String(error['fix'])).toMatch(new RegExp(`^(chmod -N|setfacl -b) -- ${path}$`));
    expect(JSON.stringify(error)).not.toContain(SECRET);
  });

  test("ls's trailing + or a macOS entry line marks an access list, and another inode refuses", () => {
    const line = (mode: string, ino = 42) => `${String(ino)} ${mode} 1 me staff 12 Dec  1 c.txt\n`;
    expect(lsShowsAcl(line('-rw-------+'), 42)).toBe(true);
    // macOS shows @ for an extended attribute where the + would be; the entry line still tells.
    expect(lsShowsAcl(`${line('-rw-------@')} 0: user:eve allow read\n`, 42)).toBe(true);
    expect(lsShowsAcl(line('-rw-------@'), 42)).toBe(false);
    expect(lsShowsAcl(line('-rw-------.'), 42)).toBe(false);
    expect(lsShowsAcl(line('-rw-------'), 42)).toBe(false);
    // A path swapped for another file after it was opened.
    expect(lsShowsAcl(line('-rw-------', 43), 42)).toBe(true);
    expect(lsShowsAcl('', 42)).toBe(true);
    expect(aclListing('darwin', '-f')).toEqual(['ls', '-ledi', '--', '-f']);
    expect(aclListing('linux', '-f')).toEqual(['ls', '-ldi', '--', '-f']);
  });

  test('a path that names another file while its access list is read is refused', async () => {
    const path = fileWith('swapped.txt', `s=${SECRET}\n`);
    const other = fileWith('other.txt', 'o=1\n');
    const io = {
      ...countingReads(),
      hasAcl: (checked: string) => {
        renameSync(other, checked);
        return false;
      },
    };
    const error = await thrownBy(() => readCookieSources({ cookie: undefined, file: path }, io));
    expect(error['code']).toBe('X_CLI_BAD_FLAG');
    expect(String(error['cause'])).toContain('changed since it was opened');
    const gone = fileWith('gone.txt', `s=${SECRET}\n`);
    const removed = await thrownBy(() =>
      readCookieSources(
        { cookie: undefined, file: gone },
        {
          ...countingReads(),
          hasAcl: (checked: string) => {
            rmSync(checked);
            return false;
          },
        },
      ),
    );
    expect(String(removed['cause'])).toContain('changed since it was opened');
  });

  test('a symbolic link is refused, so the file checked is the file read', async () => {
    const target = fileWith('target.txt', `s=${SECRET}\n`);
    const link = join(dir, 'link.txt');
    symlinkSync(target, link);
    const io = countingReads();
    const error = await thrownBy(() => readCookieSources({ cookie: undefined, file: link }, io));
    expect(error['code']).toBe('X_CLI_BAD_FLAG');
    expect(String(error['cause'])).toContain('is a symbolic link');
    expect(io.reads).toBe(0);
  });

  test('a file that grew past the cap after its size was read is refused while it is read', () => {
    const path = fileWith('grown.txt', 'a'.repeat(MAX_COOKIE_BYTES + 10));
    const fd = openSync(path, 'r');
    try {
      expect(() => readFdCapped(fd, path)).toThrow(`over ${String(MAX_COOKIE_BYTES)} bytes`);
    } finally {
      closeSync(fd);
    }
    const small = fileWith('small.txt', 's=\u20ac\n');
    const smallFd = openSync(small, 'r');
    try {
      expect(readFdCapped(smallFd, small)).toBe('s=\u20ac\n');
    } finally {
      closeSync(smallFd);
    }
  });

  test('"# " starts a comment, and a name that begins with # is a cookie', () => {
    expect(parseCookieLines(`#\n# note=x\n#session=${SECRET}\n`, FILE_FIX)).toEqual([
      { name: '#session', value: SECRET },
    ]);
  });

  test('an empty value is refused, never read as the flag left out', async () => {
    const error = await thrownBy(() => readCookieSources({ cookie: 'a=1', file: '' }, noStdin));
    expect(error['code']).toBe('X_CLI_BAD_FLAG');
    expect(String(error['cause'])).toContain('is empty');
  });

  test('a missing file is refused by path', async () => {
    const error = await thrownBy(() =>
      readCookieSources({ cookie: undefined, file: join(dir, 'nope.txt') }),
    );
    expect(error['code']).toBe('X_CLI_BAD_FLAG');
    expect(String(error['cause'])).toContain('nope.txt');
  });

  test('a malformed line is refused by its line number and never shows a value', async () => {
    const text = `ok=1\n# note\nno-equals-${SECRET}\n`;
    const error = (() => {
      try {
        parseCookieLines(text, FILE_FIX);
      } catch (thrown) {
        return thrown as unknown as Record<string, unknown>;
      }
      return expect.unreachable('expected a refusal');
    })();
    expect(error['code']).toBe('X_CLI_BAD_FLAG');
    expect(String(error['cause'])).toContain('line 3');
    expect(JSON.stringify(error)).not.toContain(SECRET);
    for (const text of [`bad name=${SECRET}`, `a=b;${SECRET}`, `=${SECRET}`]) {
      const refused = await thrownBy(async () => parseCookieLines(text, FILE_FIX));
      expect(refused['code']).toBe('X_CLI_BAD_FLAG');
      expect(String(refused['cause'])).toContain('line 1');
      expect(String(refused['message'])).not.toContain(SECRET);
      expect(JSON.stringify(refused)).not.toContain(SECRET);
    }
  });

  test('a bad line keeps the fix in its own channel, never on argv as --cookie', async () => {
    const path = fileWith('bad.txt', `no-equals-${SECRET}\n`);
    const fromFile = await thrownBy(() => readCookieSources({ cookie: undefined, file: path }));
    expect(String(fromFile['fix'])).toBe(
      `x shot / --cookie-file ${path}   # one name=value per line in that file`,
    );
    const fromStdin = await thrownBy(() =>
      readCookieSources(
        { cookie: undefined, file: '-' },
        { ...noStdin, readStdin: async () => `no-equals-${SECRET}\n` },
      ),
    );
    expect(String(fromStdin['fix'])).toBe(
      'x shot / --cookie-file -   # one name=value per line on standard input',
    );
    for (const error of [fromFile, fromStdin]) {
      expect(String(error['fix'])).not.toContain('--cookie ');
      expect(JSON.stringify(error)).not.toContain(SECRET);
    }
  });
});

describe('unit · x shot --cookie-file', () => {
  // The app root every test here runs in: written before any of them, so none depends on the
  // order `--randomize` deals them (#1690: the last test ran first and met X_NOT_IN_APP).
  beforeAll(async () => {
    await Bun.write(join(dir, 'app.config.ts'), "export const config = { name: 'fixture' };\n");
  });

  const contextFor = (argv: readonly string[]) => ({
    args: parseArgs(argv, [shotCommand.spec]),
    cwd: dir,
    runner: (command: readonly string[]) =>
      expect.unreachable(`x shot spawned ${command.join(' ')}`),
    env: {},
    bunVersion: REQUIRED_BUN,
  });

  test('the flag is parsed, and a world-readable file stops the command before anything boots', async () => {
    const path = fileWith('wide.txt', `s=${SECRET}\n`, 0o644);
    const error = await thrownBy(() =>
      shotCommand.run(contextFor(['shot', '/', '--cookie-file', path])),
    );
    expect(error['code']).toBe('X_CLI_BAD_FLAG');
    expect(String(error['cause'])).toContain('--cookie-file');
    expect(await Bun.file(join(dir, '.x', DEV_LOCK_FILE)).exists()).toBe(false);
  });

  test('"-" is a value of the flag, standard input', () => {
    const args = parseArgs(['shot', '/', '--cookie-file', '-'], [shotCommand.spec]);
    expect(args.flags.get('cookie-file')).toBe('-');
    expect(args.positionals).toEqual(['/']);
  });

  test('a cookie from the file reaches the session through x shot, scoped to the app', async () => {
    const path = fileWith('session.txt', `__Host-session=${SECRET}\n`);
    const seen: ShotSessionInit[] = [];
    const inner = fakeShotDriver([{ url: 'http://localhost:4321/', html: '<main>ok</main>' }]);
    const driver: ShotDriver = {
      name: inner.name,
      open: (init) => {
        seen.push(init);
        return inner.open(init);
      },
    };
    const argv = ['shot', '/', '--cookie-file', path, '--cdp-url', 'ws://127.0.0.1:9222/x'];
    await runShotCommand(contextFor(argv), {
      browser: async () => driver,
      boot: async () => ({ url: 'http://localhost:4321', origin: 'reused', stop: async () => {} }),
    });
    expect(seen[0]?.cookies).toEqual([
      {
        name: '__Host-session',
        value: SECRET,
        url: 'http://localhost:4321/',
        secure: true,
        path: '/',
      },
    ]);
  });
});
