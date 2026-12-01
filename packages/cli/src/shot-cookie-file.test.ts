// `--cookie-file <path|->`: the cookies of `--cookie`, from a file or standard input, so a session
// never sits in the process list. Refusals happen before anything boots and never print a value.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun has no chmod, mkdtemp or recursive remove.
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { REQUIRED_BUN } from './app-root';
import { fakeShotDriver } from './browser-launcher-fake-fixture';
import type { ShotDriver, ShotSessionInit } from './browser-launcher-port';
import { runShot, shotCommand } from './cmd-shot';
import { DEV_LOCK_FILE } from './dev-lock';
import { parseArgs } from './parse';
import { parseCookieLines, readCookieSources } from './shot-cookie-file';

const dir = mkdtempSync(join(tmpdir(), 'x-shot-cookie-file-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const SECRET = 'S3cr3t-session-value';
const fileWith = (name: string, text: string, mode = 0o600): string => {
  const path = join(dir, name);
  writeFileSync(path, text);
  chmodSync(path, mode);
  return path;
};
const noStdin = { readStdin: () => Promise.reject(new Error('stdin was read')) };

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
      },
    );
    expect(pairs).toEqual([{ name: 's', value: SECRET }]);
    expect(reads).toBe(1);
  });

  test('a file group or other can read is refused with the chmod, before it is read', async () => {
    for (const mode of [0o644, 0o640, 0o604]) {
      const path = fileWith(`open-${mode.toString(8)}.txt`, `s=${SECRET}\n`, mode);
      const error = await thrownBy(() => readCookieSources({ cookie: undefined, file: path }));
      expect(error['code']).toBe('X_CLI_BAD_FLAG');
      expect(String(error['fix'])).toBe(`chmod 600 ${path}`); // a plain path needs no quoting
      expect(JSON.stringify(error)).not.toContain(SECRET);
    }
  });

  test('a missing file is refused by path', async () => {
    const error = await thrownBy(() =>
      readCookieSources({ cookie: undefined, file: join(dir, 'nope.txt') }),
    );
    expect(error['code']).toBe('X_CLI_BAD_FLAG');
    expect(String(error['cause'])).toContain('nope.txt');
  });

  test('a malformed line is refused by its line number and never shows a value', () => {
    const text = `ok=1\n# note\nno-equals-${SECRET}\n`;
    const error = (() => {
      try {
        parseCookieLines(text);
      } catch (thrown) {
        return thrown as unknown as Record<string, unknown>;
      }
      return expect.unreachable('expected a refusal');
    })();
    expect(error['code']).toBe('X_CLI_BAD_FLAG');
    expect(String(error['cause'])).toContain('line 3');
    expect(JSON.stringify(error)).not.toContain(SECRET);
    expect(() => parseCookieLines(`bad name=${SECRET}`)).toThrow('line 1');
    expect(() => parseCookieLines(`a=b;${SECRET}`)).toThrow('line 1');
    for (const text of [`bad name=${SECRET}`, `a=b;${SECRET}`, `=${SECRET}`]) {
      try {
        parseCookieLines(text);
      } catch (thrown) {
        expect(String((thrown as Error).message)).not.toContain(SECRET);
        expect(JSON.stringify(thrown)).not.toContain(SECRET);
      }
    }
  });
});

describe('unit · x shot --cookie-file', () => {
  const contextFor = (argv: readonly string[]) => ({
    args: parseArgs(argv, [shotCommand.spec]),
    cwd: dir,
    runner: (command: readonly string[]) =>
      expect.unreachable(`x shot spawned ${command.join(' ')}`),
    env: {},
    bunVersion: REQUIRED_BUN,
  });

  test('the flag is parsed, and a world-readable file stops the command before anything boots', async () => {
    await Bun.write(join(dir, 'app.config.ts'), "export const config = { name: 'fixture' };\n");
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

  test('a cookie from the file reaches the session before the first request, scoped to the app', async () => {
    const path = fileWith('session.txt', `__Host-session=${SECRET}\n`);
    const cookies = await readCookieSources({ cookie: undefined, file: path });
    const seen: ShotSessionInit[] = [];
    const inner = fakeShotDriver([{ url: 'http://localhost:4321/', html: '<main>ok</main>' }]);
    const driver: ShotDriver = {
      name: inner.name,
      open: (init) => {
        seen.push(init);
        return inner.open(init);
      },
    };
    await runShot({
      route: '/',
      outDir: join(dir, 'out'),
      driver,
      boot: () =>
        Promise.resolve({ url: 'http://localhost:4321', origin: 'reused', stop: async () => {} }),
      settleMs: 0,
      timeoutMs: 1_000,
      fullPage: true,
      cookies,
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
