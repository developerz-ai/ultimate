// A `node:dns` binding taken BEFORE the seal is still sealed: the patch is in at module load, and
// sealing flips a gate. Each case is its own process, because what it tests is the process' FIRST
// import of `node:dns` — the in-process spellings are `sealed-dns-paths.test.ts`.

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
// why: Bun has no temp-directory or recursive-remove API; mkdtemp is the one race-free temp dir.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
// why: Bun has no temp-directory lookup; `tmpdir()` honours TMPDIR on every platform.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive; Bun.file takes one already joined.
import { join } from 'node:path';

const SRC = import.meta.dir;
/** Each spawn's ceiling: a wait that parks must fail the test, never hang the run. */
const SPAWN_TIMEOUT_MS = 20_000;
// Each test's own: above the spawn's, so a parked child is reported as its output, not a hang.
setDefaultTimeout(SPAWN_TIMEOUT_MS + 10_000);

let dir = '';

// A module an app owns: three bindings, all captured at ITS load, before anything seals.
const APP = `import { lookup } from 'node:dns/promises';
import { lookup as cb } from 'node:dns';
export { lookup, cb };
export const { lookup: bunLookup } = Bun.dns;
`;

// Dynamic imports on purpose: Bun links every builtin a static graph names before any of its
// modules runs, so a static import of the network module here could never come first.
const harness = (body: string): string => `const net = await import(${JSON.stringify(
  join(SRC, 'sealed-network.ts'),
)});
const app = await import('./app.ts');
const code = (error) => (error && typeof error === 'object' && 'code' in error ? error.code : String(error));
const viaPromise = (name) => app.lookup(name).then((answer) => answer.address, code);
const viaCallback = (name) => new Promise((done) => app.cb(name, (error, address) => done(error ? code(error) : address)));
const viaBun = (name) => app.bunLookup(name).then((answers) => answers[0].address, code);
const all = async (name) => [await viaPromise(name), await viaCallback(name), await viaBun(name)];
${body}
`;

const run = async (
  cmd: readonly string[],
  files: Readonly<Record<string, string>>,
): Promise<{ readonly exitCode: number | null; readonly out: string }> => {
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  const child = Bun.spawn([process.execPath, ...cmd], {
    cwd: dir,
    env: { ...Bun.env, ULTIMATE_TEST_ALLOW_NET: '' },
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: SPAWN_TIMEOUT_MS,
  });
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode: await child.exited, out: `${stdout}\n${stderr}` };
};

const lines = (out: string): unknown[] =>
  out
    .split('\n')
    .filter((line) => line.startsWith('['))
    .map((line) => JSON.parse(line) as unknown);

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'ultimate-dns-late-'));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('a node:dns binding captured before the seal', () => {
  test('is refused once sealed: promise, callback and Bun.dns', async () => {
    const { exitCode, out } = await run(['main.ts'], {
      'app.ts': APP,
      'main.ts': harness(`net.sealNetwork();
console.log(JSON.stringify(await all('media.example.invalid')));`),
    });
    expect(lines(out), out).toEqual([
      ['X_TEST_NETWORK_SEALED', 'X_TEST_NETWORK_SEALED', 'X_TEST_NETWORK_SEALED'],
    ]);
    expect(exitCode).toBe(0);
  });

  test('answers a mocked host with the mocked address', async () => {
    const { exitCode, out } = await run(['main.ts'], {
      'app.ts': APP,
      'main.ts': harness(`net.sealNetwork();
net.mockFetch('https://media.fake.test/*', () => new Response('{}'));
console.log(JSON.stringify(await all('media.fake.test')));`),
    });
    const mocked = '11.11.11.11';
    expect(lines(out), out).toEqual([[mocked, mocked, mocked]]);
    expect(exitCode).toBe(0);
  });

  test('passes through while unsealed, and again after unseal', async () => {
    const { exitCode, out } = await run(['main.ts'], {
      'app.ts': APP,
      'main.ts':
        harness(`const loopback = (answers) => answers.map((a) => a === '127.0.0.1' || a === '::1');
console.log(JSON.stringify(loopback(await all('localhost'))));
net.sealNetwork();
console.log(JSON.stringify(await all('media.example.invalid')));
net.unsealNetwork();
console.log(JSON.stringify(loopback(await all('localhost'))));`),
    });
    const sealed = 'X_TEST_NETWORK_SEALED';
    expect(lines(out), out).toEqual([
      [true, true, true],
      [sealed, sealed, sealed],
      [true, true, true],
    ]);
    expect(exitCode).toBe(0);
  });
});

describe('the testing preload, after node:dns was already imported', () => {
  const preload = join(SRC, 'preload.ts');
  // Either spelling builds its own namespace snapshot, so each is refused on its own.
  const EARLY: Readonly<Record<string, string>> = {
    'node:dns/promises': `import { lookup } from 'node:dns/promises';\nexport { lookup };\n`,
    'node:dns': `import { lookup as cb } from 'node:dns';\nexport const lookup = (name: string) => new Promise((ok, no) => cb(name, (e: unknown, a: unknown) => (e ? no(e) : ok(a))));\n`,
  };
  // The probe resolves through the early binding: green means the run was SEALED, not merely up.
  const probe = `import { expect, test } from 'bun:test';
import { lookup } from './early.ts';
test('sealed', async () => {
  const code = await lookup('media.example.invalid').then(() => 'resolved', (error: { code?: string }) => error.code);
  expect(code).toBe('X_TEST_NETWORK_SEALED');
});
`;

  for (const [spelling, early] of Object.entries(EARLY)) {
    test(`refuses to run after an early ${spelling}: X_TEST_DNS_SEAL_LATE, naming the fix`, async () => {
      const { exitCode, out } = await run(
        ['test', '--preload', './early.ts', '--preload', preload, './probe.test.ts'],
        { 'early.ts': early, 'probe.test.ts': probe },
      );
      expect(out).toContain('X_TEST_DNS_SEAL_LATE');
      expect(out).toContain('grep -n preload bunfig.toml');
      expect(out).toContain('--preload @ultimat3/testing/preload');
      expect(exitCode).not.toBe(0);
    });

    test(`listed first, it seals a ${spelling} binding taken after it`, async () => {
      const { exitCode, out } = await run(
        ['test', '--preload', preload, '--preload', './early.ts', './probe.test.ts'],
        { 'early.ts': early, 'probe.test.ts': probe },
      );
      expect(out).not.toContain('X_TEST_DNS_SEAL_LATE');
      expect(out).toContain(' 1 pass');
      expect(exitCode, out).toBe(0);
    });
  }
});
