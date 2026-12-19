// The e2e app outlives a test that times out. `bun test` kills every process spawned after its
// preloads when ANY test times out ("killed N dangling processes"), so an app a deploy restarted
// inside a test died at the next timeout, and every later test of the run met a refused port.
// Run as a child `bun test`: a preload spawns the app, as the e2e preload does; the file deploys,
// lets one test time out, then reads the app.

import { afterAll, expect, test } from 'bun:test';
// why: Bun has no mkdtemp and no recursive remove.
import { mkdtempSync, rmSync } from 'node:fs';
// why: Bun exposes no tmpdir() — only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path API — nothing native joins a path.
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'x-e2e-outlives-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const SERVER = `
Bun.serve({ port: Number(process.env.PORT), fetch(req) {
  const path = new URL(req.url).pathname;
  if (path === '/readyz') return new Response('ok');
  return new Response(process.env.BUILD_ID ?? 'first');
} });
`;

const PRELOAD = `
import { spawnE2eApp } from ${JSON.stringify(join(import.meta.dir, 'e2e-spawn.ts'))};
import { afterAll } from 'bun:test';
const app = await spawnE2eApp({ root: ${JSON.stringify(root)}, mode: 'serve', env: {}, readyTimeoutMs: 20_000 });
globalThis.outlivesApp = app;
afterAll(() => app.stop(), 40_000);
`;

const FILE = `
import { expect, test } from 'bun:test';
const app = globalThis.outlivesApp;
const read = () => fetch(app.base + '/build').then((r) => r.text(), () => 'refused');
test('a deploy restarts the app', async () => {
  await app.restart({ BUILD_ID: 'b2' });
  expect(await read()).toBe('b2');
}, 20_000);
test('a later test times out', () => new Promise(() => {}), 300);
test('the deployed app still answers', async () => {
  expect(await read()).toBe('b2');
});
`;

test('a deployed e2e app still answers after a later test timed out', async () => {
  await Bun.write(join(root, 'apps/web/server.ts'), SERVER);
  await Bun.write(join(root, 'preload.ts'), PRELOAD);
  await Bun.write(join(root, 'outlives.test.ts'), FILE);
  const child = Bun.spawn(
    [
      process.execPath,
      'test',
      '--preload',
      join(root, 'preload.ts'),
      join(root, 'outlives.test.ts'),
    ],
    { cwd: root, stdout: 'pipe', stderr: 'pipe', timeout: 60_000 },
  );
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const output = `${stdout}\n${stderr}`;
  // A green `bun test` names only its failures: the one test meant to time out, and no other.
  const failed = output
    .split('\n')
    .filter((line) => line.startsWith('(fail)'))
    .map((line) => line.replace(/ \[[\d.]+m?s\]$/, ''));
  expect({ failed, passed: output.includes(' 2 pass') }).toEqual({
    failed: ['(fail) a later test times out'],
    passed: true,
  });
}, 70_000);
