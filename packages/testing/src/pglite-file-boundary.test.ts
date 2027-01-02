// Drive the idle statistics alarm by hand across a real preload boundary: neither the initial
// ten-second delay nor Bun's clamping of oversized delays should make this a wall-clock test.

import { expect, test } from 'bun:test';
// why: Bun ships no temp-directory API and no recursive remove.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no platform tmpdir lookup.
import { tmpdir } from 'node:os';
// why: Bun ships no path API; the child imports workspace sources by absolute path.
import { join } from 'node:path';
import { DEFAULT_NOW } from './determinism';
import { ISOLATED_ENV } from './isolated-plugins';

const src = import.meta.dir;
const root = join(src, '..', '..', '..');
const clock = JSON.stringify(join(src, 'determinism.ts'));
const db = JSON.stringify(join(root, 'packages', 'db', 'src', 'index.ts'));

const fixture = `import { pgliteClient } from ${db};

export const client = pgliteClient();
const set = globalThis.setTimeout;
const clear = globalThis.clearTimeout;
const maxDelay = 2_147_483_647;
const pending = new Map();
export const oversized = [];
export const idleArmed = () => [...pending.values()].some(({ delay }) => delay === 10_000);

export function recordTimers() {
  globalThis.setTimeout = (fn, delay, ...args) => {
    if (delay !== 10_000 && !(delay > maxDelay)) return set(fn, delay, ...args);
    if (delay > maxDelay) oversized.push(delay);
    const handle = set(() => {}, 0);
    clear(handle);
    pending.set(handle, { delay, fire: () => fn(...args) });
    return handle;
  };
  globalThis.clearTimeout = (handle) => {
    pending.delete(handle);
    clear(handle);
  };
}

export function fireAlarmAndRetries() {
  for (let turn = 0; turn < 3; turn++) {
    const next = pending.entries().next();
    if (next.done) break;
    const [handle, { fire }] = next.value;
    pending.delete(handle);
    fire();
  }
}

export async function close() {
  try {
    await client.close();
  } finally {
    globalThis.setTimeout = set;
    globalThis.clearTimeout = clear;
    pending.clear();
  }
}
`;

const writer = `import { expect, test } from 'bun:test';
import { raw } from ${db};
import { advanceClock, DEFAULT_NOW } from ${clock};
import { client, close, idleArmed, recordTimers } from './shared';

test('successive writes arm an idle stats alarm under the advanced clock', async () => {
  try {
    expect(Date.now()).toBe(Date.parse(DEFAULT_NOW));
    await client.ping();
    advanceClock(30 * 86_400_000);
    recordTimers();
    await client.execute(raw('create table records (id int)'));
    await client.execute(raw('insert into records values (1)'));
    await client.execute(raw('insert into records values (2)'));
    expect(idleArmed()).toBe(true);
  } catch (error) {
    await close();
    throw error;
  }
}, 30_000);
`;

const reader = `import { expect, test } from 'bun:test';
import { raw } from ${db};
import { DEFAULT_NOW } from ${clock};
import { client, close, fireAlarmAndRetries, oversized, recordTimers } from './shared';

test('the next file sees no idle timer overflow and can reuse the same database', async () => {
  try {
    expect(Date.now()).toBe(Date.parse(DEFAULT_NOW));
    // The boundary restores the original globals. Reinstall the recorder before firing the alarm.
    recordTimers();
    fireAlarmAndRetries();
    expect(oversized).toEqual([]);
    // No SQL before the timer assertion: a new statement could stop the same retry loop.
    expect(await client.query(raw('select id from records order by id'))).toEqual([{ id: 1 }, { id: 2 }]);
    expect(await client.execute(raw('insert into records values (3)'))).toBe(1);
    expect(await client.query(raw('select id from records order by id'))).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
  } finally {
    await close();
  }
});
`;

test.each([
  ['the app preload', join(src, 'preload.ts')],
  ['the framework preload', join(root, 'scripts', 'test-setup.ts')],
])(
  'PGlite idle statistics across a file boundary with %s',
  async (_name, preload) => {
    const dir = await mkdtemp(join(tmpdir(), 'x-pglite-boundary-'));
    try {
      await Bun.write(join(dir, 'shared.ts'), fixture);
      await Bun.write(join(dir, 'a.test.ts'), writer);
      await Bun.write(join(dir, 'b.test.ts'), reader);
      const { [ISOLATED_ENV]: _isolated, ...env } = process.env;
      const run = Bun.spawn({
        cmd: [process.execPath, 'test', '--preload', preload, './a.test.ts', './b.test.ts'],
        cwd: dir,
        env: {
          ...env,
          ULTIMATE_TEST_NOW: DEFAULT_NOW,
          ULTIMATE_TEST_ALLOW_NET: '1',
          ULTIMATE_TEST_PGLITE_SNAPSHOTS: '',
        },
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 45_000,
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(run.stdout).text(),
        new Response(run.stderr).text(),
        run.exited,
      ]);
      const output = `${stdout}${stderr}`;
      expect({ exitCode, passed: output.includes('2 pass') }, output).toEqual({
        exitCode: 0,
        passed: true,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  60_000,
);
