// What a container's exit code says about its boot, for every ROLE, as an orchestrator reads it: a
// real process running `runRole`, the way `apps/web/server.ts` does. `ROLE=web` exited 0 for a boot
// that failed after its server was up, so `restart: on-failure` never restarted it. `live` because
// each one boots an embedded Postgres.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises'; // why: Bun has no recursive remove, only a per-file delete.
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { paced } from '@ultimat3/core/test-pace';
import { pump, reap, waitFor } from './dev-live-fixture';
import { processRoot } from './process-root-fixture';

const TIMEOUT_MS = paced(120_000);
const ROOT = processRoot(join(import.meta.dir, '..', '.hold-roles-fixture'));
/** `replicator` needs a walsender: over the embedded database it refuses, late failure or not. */
const HELD_ROLES = ['web', 'sync', 'worker', 'scheduler'] as const;

/** Each variable names the `boot.phase` line it acts on; `roles` is the last one a boot logs. */
const SERVER = `import { installLogSink, onShutdown } from '@ultimat3/core';
import { runRole } from ${JSON.stringify(join(import.meta.dir, 'serve-entry.ts'))};
const { FAIL_AFTER, STOP_AFTER, STUCK } = process.env;
if (STUCK === '1') onShutdown('stuck', () => new Promise(() => {}), { phase: 'close' });
installLogSink((line) => {
  console.log(line);
  if (!line.includes('"boot.phase"')) return;
  if (line.includes('"name":"' + STOP_AFTER + '"')) process.kill(process.pid, 'SIGTERM');
  if (line.includes('"name":"' + FAIL_AFTER + '"')) throw new TypeError('a later step refused');
});
await runRole({ root: import.meta.dir, env: Bun.env });
`;
const CONFIG = `import { defineConfig } from '@ultimat3/core';
export const config = defineConfig({ name: 'hold-roles', drain: { deadlineMs: 2000 } });
`;

beforeAll(async () => {
  await rm(ROOT, { recursive: true, force: true });
  await Bun.write(join(ROOT, 'package.json'), '{"name":"hold-roles","version":"1.0.0"}');
  await Bun.write(join(ROOT, 'app.config.ts'), CONFIG);
  await Bun.write(join(ROOT, 'server.ts'), SERVER);
});

afterAll(async () => {
  await rm(ROOT, { recursive: true, force: true });
});

interface Exit {
  readonly code: number;
  readonly output: string;
}

/** Four at a time: each is a process with a Postgres of its own, and one after the other took 75 s. */
const AT_ONCE = 4;
let running = 0;
const waiting: (() => void)[] = [];

async function container(...args: Parameters<typeof runContainer>): Promise<Exit> {
  if (running >= AT_ONCE) await new Promise<void>((resolve) => waiting.push(resolve));
  running += 1;
  try {
    return await runContainer(...args);
  } finally {
    running -= 1;
    waiting.shift()?.();
  }
}

/** One container: its exit code and everything it wrote. `stopped`: SIGTERM once it serves. */
async function runContainer(
  role: string,
  env: Readonly<Record<string, string>>,
  stopped = false,
): Promise<Exit> {
  const state = join(ROOT, `.x-${role}-${Object.keys(env).join('-')}-${String(stopped)}`);
  const child = Bun.spawn(['bun', join(ROOT, 'server.ts')], {
    cwd: ROOT,
    env: {
      ...Bun.env,
      ROLE: role,
      NODE_ENV: 'test',
      PORT: '0',
      METRICS_PORT: '0',
      ULTIMATE_STATE_DIR: state,
      ...env,
    },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const output = pump(child.stdout);
  const errors = pump(child.stderr);
  try {
    if (stopped) {
      await Promise.race([waitFor(output, '"ultimate started"'), child.exited]);
      child.kill('SIGTERM');
    }
    const code = await child.exited;
    return { code, output: output.seen() + errors.seen() };
  } finally {
    await reap([child.pid]);
    // Its Postgres, in this test's own time: all of them were 600 MB for a hook that has 5 s.
    await rm(state, { recursive: true, force: true });
  }
}

describe('live · the exit code of a container', () => {
  test.concurrent.each([...HELD_ROLES, 'replicator'])(
    'ROLE=%s whose boot fails after the role is up exits 1, its error said once',
    async (role) => {
      const { code, output } = await container(role, { FAIL_AFTER: 'roles' });
      expect(output.split('"ultimate boot failed"')).toHaveLength(2);
      expect(output).not.toContain('ultimate boot interrupted by shutdown');
      if (role !== 'replicator') expect(output).toContain('a later step refused');
      expect(code).toBe(1);
    },
    TIMEOUT_MS,
  );

  test.concurrent.each(HELD_ROLES)(
    'ROLE=%s stopped once it serves exits 0',
    async (role) => {
      const { code, output } = await container(role, {}, true);
      expect(output).toContain('"ultimate started"');
      expect(output).not.toContain('ultimate boot failed');
      expect(code).toBe(0);
    },
    TIMEOUT_MS,
  );

  test.concurrent.each(HELD_ROLES)(
    'ROLE=%s stopped while it boots exits 0, said once and as no failure',
    async (role) => {
      const { code, output } = await container(role, { STOP_AFTER: 'app-load' });
      expect(output).not.toContain('ultimate boot failed');
      expect(code).toBe(0);
    },
    TIMEOUT_MS,
  );

  test.concurrent.each([
    { when: 'once it serves', env: {}, stopped: true },
    { when: 'while it boots', env: { STOP_AFTER: 'app-load' }, stopped: false },
  ])(
    'a drain that ran out of its budget exits 70, stopped $when',
    async ({ env, stopped }) => {
      const { code } = await container('web', { ...env, STUCK: '1' }, stopped);
      expect(code).toBe(70);
    },
    TIMEOUT_MS,
  );
});
