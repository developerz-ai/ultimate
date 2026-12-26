// The process `x dev` starts over a page that does not parse: its URL answers the reason, at the line,
// where it answered the app's own "Page not found". The boot is the real one (`startDev`).

import { afterAll, beforeAll, expect, test } from 'bun:test';
// why: Bun has no recursive remove, only a per-file delete.
import { rm } from 'node:fs/promises';
// why: Bun exposes no path-join primitive; Bun.write takes a joined path.
import { join } from 'node:path';
import { resetLifecycle } from '@ultimat3/core';
import type { DevServer } from './cmd-dev';
import { startDev } from './cmd-dev';
import { DEV_FIXTURE_FILES, resetRegistries } from './cmd-dev-fixture';
import { REFRESH_SCRIPT_PATH } from './dev-refresh-script';
import { processRoot } from './process-root-fixture';

const ROOT = processRoot(join(import.meta.dir, '..', '.dev-overlay-fixture'));
const PAGE = 'apps/web/app/broken/page.tsx';
const BOOT_TIMEOUT_MS = 60_000;

let server: DevServer;

beforeAll(async () => {
  await rm(ROOT, { recursive: true, force: true });
  for (const [path, contents] of Object.entries(DEV_FIXTURE_FILES)) {
    await Bun.write(join(ROOT, path), contents);
  }
  await Bun.write(
    join(ROOT, PAGE),
    'export function Page() {\n  const x = ;\n  return <p>{x}</p>;\n}\n',
  );
  resetRegistries();
  server = await startDev({ root: ROOT, port: 0, env: {}, roles: ['web'] });
}, BOOT_TIMEOUT_MS);

afterAll(async () => {
  try {
    await server?.stop();
    await rm(ROOT, { recursive: true, force: true });
  } finally {
    resetRegistries();
    resetLifecycle();
  }
}, BOOT_TIMEOUT_MS);

test('the page answers its own parse error; the pages that loaded are served', async () => {
  const headers = { accept: 'text/html' };
  const broken = await fetch(`${server.url}/broken`, { headers });
  expect(broken.status).toBe(500);
  const text = await broken.text();
  expect(text).toContain(`${PAGE}:2:13 does not parse: Unexpected ;`);
  expect(text).toContain('&gt; 2 |   const x = ;');
  const fine = await fetch(`${server.url}/hello`, { headers });
  expect(fine.status).toBe(200);
  // Nobody asked this server to refresh a tab, as `x shot` does not: its pages name no script.
  expect(await fine.text()).not.toContain(REFRESH_SCRIPT_PATH);
  const script = await fetch(server.url + REFRESH_SCRIPT_PATH);
  expect(script.status).toBe(404);
  await script.text();
});
