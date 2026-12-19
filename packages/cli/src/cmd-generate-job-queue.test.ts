// `x g job` / `x g task` read the queue off the app's own `app.config.ts`: an app whose worker
// serves only `banks` gets a job on `banks`, never `default`. Run through `generateCommand` itself,
// so a command that stopped reading `jobs.queues` is red here — `generate()` alone cannot see it.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun has no mkdtemp, mkdir, symlink or recursive remove — a throwaway app root is node:fs's.
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path API — nothing native joins a path.
import { join } from 'node:path';
import { REQUIRED_BUN } from './app-root';
import { generateCommand } from './cmd-generate';
import { writeNewApp } from './cmd-new';
import type { CommandContext } from './command';
import { exec } from './exec';

/** This package's own workspace links: `app.config.ts` imports `@ultimat3/core`. */
const FRAMEWORK = join(import.meta.dir, '..', 'node_modules', '@ultimat3');

let root = '';

const run = (kind: string, name: string) => {
  const ctx: CommandContext = {
    args: {
      command: 'g',
      subcommand: undefined,
      positionals: [kind, name],
      flags: new Map([['feature', 'links']]),
      json: false,
      help: false,
      passthrough: [],
    },
    cwd: root,
    runner: exec,
    env: {},
    bunVersion: REQUIRED_BUN,
  };
  return generateCommand.run(ctx);
};

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'x-generate-job-queue-'));
  await writeNewApp(root, { name: 'banking', example: false });
  await mkdir(join(root, 'node_modules'), { recursive: true });
  await symlink(FRAMEWORK, join(root, 'node_modules', '@ultimat3'));
  await mkdir(join(root, 'apps/web/app/links'), { recursive: true });
  const configPath = join(root, 'app.config.ts');
  const configured = (await Bun.file(configPath).text()).replace(
    "jobs: { queues: ['default'], concurrency: 4 }",
    "jobs: { queues: ['banks'], concurrency: 4 }",
  );
  expect(configured).toContain("queues: ['banks']");
  await Bun.write(configPath, configured);
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('unit · x g names the queue app.config.ts serves', () => {
  test('a job, and its test, land on banks', async () => {
    const result = await run('job', 'purge-orphans');
    expect(result.ok).toBe(true);
    const dir = join(root, 'apps/web/app/links/jobs');
    expect(await Bun.file(join(dir, 'purge-orphans.ts')).text()).toContain("  queue: 'banks',\n");
    expect(await Bun.file(join(dir, 'purge-orphans.job.test.ts')).text()).toContain(
      "expect(described.queue).toBe('banks');",
    );
  }, 60_000);

  test("a task's job lands on banks too", async () => {
    const result = await run('task', 'nightly');
    expect(result.ok).toBe(true);
    const job = await Bun.file(join(root, 'apps/web/app/links/jobs/nightly-job.ts')).text();
    expect(job).toContain("  queue: 'banks',\n");
  }, 60_000);
});
