// The `fix:` of `X_MANIFEST_BREAKING`, taken out of the gate's own report and run: a real app in a
// real repository, broken against `main`, the `x` CLI as a child. The line has to turn the
// `contract-diff` step green wherever it is printed, a break already committed on the branch
// included: a pull request is compared with its merge base, which no later `x manifest` moves.

import { afterAll, beforeAll, expect, test } from 'bun:test';
// why: Bun ships no chmod, no mkdir and no recursive remove; `tempTree()` is tier 5.
import { chmod, mkdir, rm } from 'node:fs/promises';
// why: Bun exposes no path API.
import { join } from 'node:path';

/** Under `.x/`, which git ignores, and inside the package so the app resolves `@ultimat3/*`. */
const HOME = join(import.meta.dir, '..', '.x', 'fixtures', `errors-fix-${String(process.pid)}`);
const CLI = join(import.meta.dir, '..', '..', 'cli', 'src', 'bin.ts');
const RUN_DEADLINE_MS = 30_000;

/** Git stops at `HOME`: an app whose own repository is missing never reaches the checkout's. */
const ENV: Record<string, string> = {
  PATH: `${join(HOME, 'bin')}:${Bun.env['PATH'] ?? ''}`,
  HOME: Bun.env['HOME'] ?? HOME,
  GIT_CEILING_DIRECTORIES: HOME,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_COUNT: '4',
  GIT_CONFIG_KEY_0: 'user.name',
  GIT_CONFIG_VALUE_0: 'test',
  GIT_CONFIG_KEY_1: 'user.email',
  GIT_CONFIG_VALUE_1: 'test@example.com',
  GIT_CONFIG_KEY_2: 'maintenance.auto',
  GIT_CONFIG_VALUE_2: 'false',
  GIT_CONFIG_KEY_3: 'gc.auto',
  GIT_CONFIG_VALUE_3: '0',
};

/** One shell line in the app, as its reader runs it. */
async function sh(cwd: string, line: string, env: Record<string, string> = {}) {
  const child = Bun.spawn(['sh', '-c', line], {
    cwd,
    env: { ...ENV, ...env },
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: RUN_DEADLINE_MS,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
}

async function must(cwd: string, line: string): Promise<void> {
  const { code, stdout, stderr } = await sh(cwd, line);
  expect(code, `${line}\n${stdout}\n${stderr}`).toBe(0);
}

const entityWith = (columns: string): string => `
import { entity, text, uuid } from '@ultimat3/entity';
export const post = entity('posts', { columns: { id: uuid().primaryKey(), ${columns} } });
`;
const ENTITY = 'apps/web/app/post/entity.ts';

/** `main` publishes a column at `version`; the branch off it drops that column. */
async function brokenApp(version: string, name: string): Promise<string> {
  const app = join(HOME, name);
  const write = (path: string, text: string) => Bun.write(join(app, path), text);
  await write('package.json', `${JSON.stringify({ name: 'fixture', version, type: 'module' })}\n`);
  await write('x.verify.json', '{ "steps": [], "skip": {} }\n');
  await write(
    'app.config.ts',
    `import { defineConfig } from '@ultimat3/core';\nexport const config = defineConfig({ name: 'fixture' });\n`,
  );
  await write(ENTITY, entityWith('title: text(), slug: text()'));
  await must(app, 'git init -q -b main . && x manifest && git add -A && git commit -qm publish');
  await must(app, 'git update-ref refs/remotes/origin/main HEAD && git checkout -qb feature');
  await write(ENTITY, entityWith('title: text()'));
  await must(app, 'x manifest');
  return app;
}

interface Verdict {
  readonly ok: boolean;
  readonly fixes: readonly string[];
}

/** The step's verdict and the `fix:` of each `X_MANIFEST_BREAKING` in it, read off `--json`. */
async function contractDiff(app: string, env: Record<string, string>): Promise<Verdict> {
  const { stdout, stderr } = await sh(app, 'x verify --only contract-diff --json', env);
  const line = stdout.trim().split('\n').at(-1) ?? '';
  const report = JSON.parse(line === '' ? `{"stderr":${JSON.stringify(stderr)}}` : line) as {
    steps: { ok: boolean; findings: { code: string; fix: string }[] }[];
  };
  const [step] = report.steps;
  return {
    ok: step?.ok === true,
    fixes: (step?.findings ?? [])
      .filter((finding) => finding.code === 'X_MANIFEST_BREAKING')
      .map((finding) => finding.fix),
  };
}

beforeAll(async () => {
  await mkdir(join(HOME, 'bin'), { recursive: true });
  const x = join(HOME, 'bin', 'x');
  await Bun.write(x, `#!/bin/sh\nexec '${process.execPath}' '${CLI}' "$@"\n`);
  await chmod(x, 0o755);
});

afterAll(() => rm(HOME, { recursive: true, force: true }));

const PULL_REQUEST = { CI: 'true', GITHUB_BASE_REF: 'main' };
const LAPTOP = {};

test.concurrent.each([
  ['0.x', '0.1.0', '1.0.0', 'committed', PULL_REQUEST],
  ['0.x', '0.1.0', '1.0.0', 'uncommitted', LAPTOP],
  ['1.x', '1.4.2', '2.0.0', 'committed', PULL_REQUEST],
  ['1.x', '1.4.2', '2.0.0', 'uncommitted', LAPTOP],
] as const)(
  'the printed fix clears the break: a %s app at %s goes to %s, the break %s',
  async (major, from, to, break_, env) => {
    const app = await brokenApp(from, `${major}-${break_}`);
    if (break_ === 'committed') await must(app, 'git add -A && git commit -qm break');

    const red = await contractDiff(app, env);
    expect([red.ok, red.fixes.length]).toEqual([false, 1]);

    await must(app, red.fixes[0] ?? '');
    expect(await contractDiff(app, env)).toEqual({ ok: true, fixes: [] });
    expect(
      ((await Bun.file(join(app, 'package.json')).json()) as { version: string }).version,
    ).toBe(to);
    // And it leaves nothing for the next step to refuse: the files the bump made stale are written.
    await must(app, 'x manifest --check');
  },
  2 * RUN_DEADLINE_MS,
);
