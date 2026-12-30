// `x dev` after a broken save is fixed: a new page saved with a syntax error is a load finding, and
// the save that fixes it logged "reloaded" while the route answered 404 until a manual restart —
// the route table is mounted once, at boot. A generation this process cannot mount is a restart.
// So is a page whose file was deleted. The boot is the real one (`startDev`), the save a file on disk.

import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun has no recursive remove nor a bare mkdir, only a per-file write and delete.
import { mkdir, rm } from 'node:fs/promises';
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join, relative } from 'node:path';
import { resetLifecycle } from '@ultimat3/core';
import type { StalePin } from './app-reload-graph';
import type { DevServer } from './cmd-dev';
import { startDev } from './cmd-dev';
import { DEV_FIXTURE_FILES, resetRegistries } from './cmd-dev-fixture';
import { processRoot } from './process-root-fixture';

const PROCESS_ROOT = processRoot(join(import.meta.dir, '..', '.dev-recovery-fixture'));
const PAGE = 'apps/web/app/fresh/page.tsx';
/** The fixture's own page, under a new path: a route the boot never mounted. */
const GOOD = DEV_FIXTURE_FILES['apps/web/app/hello/page.tsx'] ?? '';
/** Generous and explicit, for the reason `cmd-dev.test.ts` gives: a hang reports as a hang. */
const BOOT_TIMEOUT_MS = 60_000;

/** New for each test: Bun keeps a page by its path, and a repeat got the last run's. */
let root: string;
let server: DevServer | undefined;
type Outcome =
  | { readonly kind: 'reload'; readonly file: string }
  | { readonly kind: 'restart'; readonly pins: readonly StalePin[]; readonly line: string };
let settle: (outcome: Outcome) => void = () => undefined;

// An app and a boot for each test. Every outcome here is a restart, and the process that decides one
// ends with it: kept for the next test, it goes on naming what the last one deleted or added.
beforeEach(async () => {
  root = join(PROCESS_ROOT, crypto.randomUUID());
  for (const [path, contents] of Object.entries(DEV_FIXTURE_FILES)) {
    await Bun.write(join(root, path), contents);
  }
  // The page's directory exists at boot, so the watcher's first tick names the page, not a new dir.
  await mkdir(join(root, PAGE, '..'), { recursive: true });
  resetRegistries();
  server = await startDev({
    root,
    port: 0,
    env: {},
    roles: ['web'],
    onReload: (file) => settle({ kind: 'reload', file }),
    onRestart: (pins, line) => settle({ kind: 'restart', pins, line }),
  });
}, BOOT_TIMEOUT_MS);

afterEach(async () => {
  try {
    await server?.stop();
  } finally {
    server = undefined;
    resetRegistries();
    resetLifecycle();
  }
}, BOOT_TIMEOUT_MS);
afterAll(() => rm(PROCESS_ROOT, { recursive: true, force: true }));

/** What `/_x` lists for the server this test booted. */
const findings = () => server?.findings ?? expect.unreachable('not booted');

/** Writes the page and resolves with what the watcher's rebuild made of it. */
const save = async (contents: string): Promise<Outcome> => {
  const landed = next();
  await Bun.write(join(root, PAGE), contents);
  return landed;
};

/** What the next rebuild makes of what changed. */
const next = (): Promise<Outcome> =>
  new Promise<Outcome>((resolve) => {
    settle = resolve;
  });

describe('unit · x dev after a load failure', () => {
  // One test, because the fix is only a fix after the break: saved first, the good page registers
  // /fresh, and the broken save then reads as a change to what x dev mounts.
  test(
    'a new page that will not import is a restart with a red ready line, and so is the save that fixes it',
    async () => {
      const broken = await save(GOOD.replace('generation one', 'generation two').replace(')', ''));
      expect(broken.kind).toBe('restart');
      // The log says why — a module fails to load — never "a module that defines a primitive".
      expect(broken.kind === 'restart' ? broken.line : '').toBe(
        `restarting: ${PAGE} changed which modules load (${PAGE}:8:11 fails to load) — the new process prints the verdict`,
      );
      expect(findings().map((finding) => finding.at)).toContain(`${PAGE}:8:11`);
      // Supervised, the restart IS the answer: `/_x` carries no X_DEV_RESTART_REQUIRED beside it.
      expect(findings().map((finding) => finding.code)).not.toContain('X_DEV_RESTART_REQUIRED');

      // The route the fix adds was never mounted, so it restarts too, naming the page.
      const fixed = await save(GOOD.replace('generation one', 'generation three'));
      expect(fixed.kind).toBe('restart');
      const pins = fixed.kind === 'restart' ? fixed.pins : [];
      expect(pins.map((pin) => relative(root, pin.pinned))).toEqual([PAGE]);
      expect(pins.map((pin) => relative(root, pin.changed))).toEqual([PAGE]);
      expect(fixed.kind === 'restart' ? fixed.line : '').toBe(
        `restarting: ${PAGE} changed what x dev mounts (route /fresh (ssr, app) added) — the route table is built once, at boot`,
      );
    },
    BOOT_TIMEOUT_MS,
  );

  // A rescan registers what it finds and takes nothing back, so the page of a deleted file was
  // "reloaded", and answered 200 until the next start.
  test(
    'a page that was mounted and is deleted is a restart that names its route',
    async () => {
      const gone = 'apps/web/app/hello/page.tsx';
      const landed = next();
      await rm(join(root, gone));
      const outcome = await landed;
      expect(outcome.kind === 'restart' ? outcome.line : outcome.kind).toContain(
        'route /hello (ssr, app) removed',
      );
    },
    BOOT_TIMEOUT_MS,
  );
});
