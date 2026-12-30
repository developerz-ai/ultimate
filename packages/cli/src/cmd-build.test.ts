import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs'; // why: Bun has no mkdtemp and no recursive remove.
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import { frameworkVersion, VERSION_DEFINE } from '@ultimat3/core';
import { REQUIRED_BUN } from './app-root';
import {
  argsFor,
  BUILD_ENTRY,
  BUILD_TARGETS,
  BuildEntryMissingError,
  binaryArgs,
  buildCommand,
  buildResult,
  preflightResult,
  readTarget,
  requireEntry,
} from './cmd-build';
import { planNewApp } from './cmd-new';
import type { CommandContext } from './command';
import type { ExecResult, Runner } from './exec';
import { exec as spawned } from './exec';
import type { CommandResult } from './output';
import { renderHuman, renderJson } from './output';
import { parseArgs } from './parse';
import { SPECS } from './registry';
import type { StaticReport } from './static-report';
import { STATIC_REPORT_FILE, writeStaticReport } from './static-report';
import type { ThrownShape } from './thrown-by-fixture';
import { thrownBy } from './thrown-by-fixture';

test('every build target has an entry, and `x new` writes every one of them', () => {
  const scaffolded = new Set(planNewApp({ name: 'entry-app', example: true }).map((f) => f.path));
  for (const target of BUILD_TARGETS) {
    // This is the bug the table exists to prevent: `binary` compiled `apps/web/server.ts` and
    // `static` ran `apps/web/prerender.ts` while `x new` wrote neither, so a scaffolded app had
    // no deployable artifact at all.
    expect(scaffolded.has(BUILD_ENTRY[target])).toBe(true);
  }
});

test('the spawned command names the same file the entry check required', () => {
  const root = '/app';
  // Every target but `prebuilt`, which spawns nothing: it IS the process the image build runs.
  const spawned = BUILD_TARGETS.filter((target) => target !== 'prebuilt');
  expect(spawned).toHaveLength(BUILD_TARGETS.length - 1);
  for (const target of spawned) {
    expect(argsFor(target, { root, tag: 't', out: '/out' }).join(' ')).toContain(
      join(root, BUILD_ENTRY[target]),
    );
  }
});

// The image is stamped with the manifest's own build id: an empty BUILD_ID made every role
// compute one at boot, and two replicas of one image could disagree about it.
test('the docker build passes the build id as the BUILD_ID build arg', () => {
  const command = argsFor('docker', { root: '/app', tag: 't', out: '/out', buildId: 'abc123' });
  const at = command.indexOf('--build-arg');
  expect(at).toBeGreaterThan(-1);
  expect(command[at + 1]).toBe('BUILD_ID=abc123');
});

test('a missing entry is refused by name, before anything is spawned', () => {
  const dir = mkdtempSync(join(tmpdir(), 'x-build-'));
  try {
    const thrown: ThrownShape = thrownBy(() => requireEntry(dir, 'binary'));
    expect(thrown.code).toBe('X_BUILD_ENTRY_MISSING');
    expect(thrown.cause).toContain('apps/web/server.ts');
    expect(thrown.fix).toContain('apps/web/server.ts');
    // Declared beside its one thrower, never in a file split off `errors.ts` for its size.
    expect(() => requireEntry(dir, 'binary')).toThrow(BuildEntryMissingError);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an entry that is present resolves to its absolute path', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'x-build-'));
  try {
    await Bun.write(join(dir, 'docker/Dockerfile'), 'FROM oven/bun:1.3-alpine\n');
    expect(requireEntry(dir, 'docker')).toBe(join(dir, 'docker', 'Dockerfile'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the binary target defines the version the executable has no manifest to read', () => {
  // The bug this pins: without the define, `frameworkVersion()` finds no `package.json` inside
  // `/$bunfs` and the artifact throws before any role starts. `packages/core/e2e/version.e2e.test.ts`
  // compiles and runs both halves; this one holds the flag that connects them.
  const args = binaryArgs('/app', '/out');
  const at = args.indexOf('--define');
  expect(at).toBeGreaterThan(-1);
  expect(args[at + 1]).toBe(`${VERSION_DEFINE}="${frameworkVersion()}"`);
  expect(args[at + 1]).toMatch(/^ULTIMATE_FRAMEWORK_VERSION="\d+\.\d+\.\d+/);
});

test('the binary target reads its app tree’s package.json and tsconfig.json at run time', () => {
  // The binary imports the tree it is started in; a standalone executable that does not autoload
  // both resolves no package `exports` and no `paths` alias there (`Cannot find module
  // '@ultimat3/core' from '<app>/app.config.ts'`). `e2e/binary-launch.e2e.test.ts` runs one.
  const args = binaryArgs('/app', '/out');
  expect(args).toContain('--compile-autoload-package-json');
  expect(args).toContain('--compile-autoload-tsconfig');
  expect(args.indexOf('--compile-autoload-package-json')).toBeLessThan(
    args.indexOf(join('/app', BUILD_ENTRY.binary)),
  );
});

const exec = (ok: boolean): ExecResult => ({
  command: ['docker', 'build'],
  code: ok ? 0 : 1,
  ok,
  stdout: 'Step 1/9 : FROM oven/bun:1.3-alpine',
  stderr: ok ? '' : 'ERROR: failed to solve: process did not complete successfully',
  durationMs: 12,
});

test('a failed build says so in its summary line, not "built docker"', () => {
  const failed = buildResult({
    target: 'docker',
    artifact: 'app:dev',
    command: ['docker', 'build'],
    result: exec(false),
  });
  expect(failed.ok).toBe(false);
  // The bug: `summary` was `msg('cli.build.done')` unconditionally, so a build that exited 1
  // printed `✗ built docker` — and every reader whose channel is the summary line read a success.
  expect(failed.summary).not.toContain('built');
  expect(
    buildResult({
      target: 'docker',
      artifact: 'app:dev',
      command: ['docker', 'build'],
      result: exec(true),
    }).summary,
  ).toBe('built docker');
});

test("a failed build's own output reaches --json, not only the terminal", () => {
  const failed = buildResult({
    target: 'docker',
    artifact: 'app:dev',
    command: ['docker', 'build'],
    result: exec(false),
  });
  // `lines` is declared human-only and "never carries data JSON does not have" — and `renderJson`
  // drops it. The builder's own stderr was therefore invisible to CI, which runs `--json`.
  const payload = JSON.parse(renderJson(failed)) as { data: { output?: string } };
  expect(payload.data.output).toContain('failed to solve');
  expect(failed.lines?.join('\n')).toContain('failed to solve');
});

// `x verify`'s budgets step runs this build and reports its findings unchanged (plan 101, 21), so
// a static failure whose fix was `x verify --json` sent the reader round the loop it came from.
test('a failed static build points at the build, whose --json carries the builder output', () => {
  const failed = buildResult({
    target: 'static',
    artifact: '.x/static',
    command: ['bun', 'run', 'apps/web/prerender.ts'],
    result: exec(false),
  });
  expect(failed.findings?.map((finding) => finding.fix)).toEqual([
    'x build --target static --json',
  ]);
});

test('a build blocked by the static gate still reports as the build command', () => {
  const verify: CommandResult = {
    ok: false,
    command: 'verify',
    summary: '1 of 6 steps failed',
    steps: [{ name: 'lint', ok: false, durationMs: 3, findings: [] }],
  };
  // An agent keys `--json` off `command`: a `build` that answers `"command":"verify"` sends it to
  // re-run a gate it never asked for, and hides that the build never started.
  expect(preflightResult(verify).command).toBe('build');
  expect(preflightResult(verify).steps).toBe(verify.steps);
  expect(preflightResult(verify).ok).toBe(false);
});

test('an unknown target names the known ones and a working invocation', () => {
  expect(readTarget(undefined)).toBe('docker');
  const thrown: ThrownShape = thrownBy(() => readTarget('lambda'));
  expect(thrown.code).toBe('X_CLI_UNKNOWN_COMMAND');
  expect(thrown.fix).toBe('x build --target docker');
});

/** An app root with the docker entry `x build --target docker` requires. */
async function buildRoot(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'x-build-run-'));
  await Bun.write(join(dir, 'app.config.ts'), "export const config = { name: 'fixture' };\n");
  // The docker target reads the manifest's build id, which names the app from its package.json.
  await Bun.write(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'build-run', version: '1.0.0' }),
  );
  await Bun.write(join(dir, 'docker', 'Dockerfile'), 'FROM oven/bun:1.3-alpine\n');
  // Strict is the default: the fixture has no workspace package, so the step that reads them says why.
  await Bun.write(
    join(dir, 'x.verify.json'),
    JSON.stringify({ skip: { 'package-shape': 'the fixture declares no workspace package' } }),
  );
  return dir;
}

function scriptedRunner(failOn?: string): { runner: Runner; ran: string[][] } {
  const ran: string[][] = [];
  const runner: Runner = async (command) => {
    ran.push([...command]);
    const failed = failOn !== undefined && command.includes(failOn);
    return {
      command,
      code: failed ? 2 : 0,
      ok: !failed,
      stdout: '',
      stderr: failed ? `${failOn} refused` : '',
      durationMs: 5,
    };
  };
  return { runner, ran };
}

const buildContext = (argv: readonly string[], cwd: string, runner: Runner): CommandContext => ({
  args: parseArgs(argv, SPECS),
  cwd,
  runner,
  env: {},
  bunVersion: REQUIRED_BUN,
});

test('x build runs the static gate FIRST and only then the builder', async () => {
  const dir = await buildRoot();
  try {
    const { runner, ran } = scriptedRunner();
    const result = await buildCommand.run(buildContext(['build', '--tag', 'app:ci'], dir, runner));
    expect(result.ok).toBe(true);
    expect(result.command).toBe('build');
    // Whether there is a docker, then the gate's own two subprocesses; the docker build is last.
    expect(ran[0]).toEqual(['docker', '--version']);
    // `-p .`: the fixture root declares no `references`, so the typecheck is content-hashed (#450).
    expect(ran[1]).toEqual(['bunx', '--no-install', 'tsc', '-p', '.', '--pretty', 'false']);
    expect(ran.at(-1)?.slice(0, 2)).toEqual(['docker', 'build']);
    expect(ran.at(-1)).toContain('app:ci');
    expect(ran.at(-1)?.some((arg) => /^BUILD_ID=\S+$/.test(arg))).toBe(true);
    expect(result.data).toMatchObject({ target: 'docker', artifact: 'app:ci' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test('a red static gate blocks the build — the builder is never spawned', async () => {
  const dir = await buildRoot();
  try {
    const { runner, ran } = scriptedRunner('tsc');
    const result = await buildCommand.run(buildContext(['build'], dir, runner));
    expect(result.ok).toBe(false);
    // Reported as the command the caller ran, and the artifact was never attempted.
    expect(result.command).toBe('build');
    expect(ran.some((command) => command[0] === 'docker' && command[1] === 'build')).toBe(false);
    expect(result.steps?.find((step) => step.name === 'typecheck')?.ok).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

// Minutes of typecheck and lint, and then: there is no docker here.
test('no docker on the box is said before the gate runs, by the fix that names it', async () => {
  const dir = await buildRoot();
  try {
    const ran: string[][] = [];
    // The real runner over a PATH that holds nothing: its own refusal is the one the reader gets.
    const runner: Runner = (command, options) => {
      ran.push([...command]);
      return spawned(command, { ...options, env: { PATH: dir } });
    };
    const refused = await buildCommand
      .run(buildContext(['build'], dir, runner))
      .catch((error: unknown) => error);
    expect(ran).toEqual([['docker', '--version']]);
    expect(refused).toMatchObject({ fix: expect.stringContaining('docker') });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

// WSL without its integration has a `docker` that prints how to install one, and exits 1.
test('a docker that will not even say its version ends the build before the gate', async () => {
  const dir = await buildRoot();
  try {
    const { runner, ran } = scriptedRunner('--version');
    const result = await buildCommand.run(buildContext(['build'], dir, runner));
    expect(ran).toEqual([['docker', '--version']]);
    expect(result.ok).toBe(false);
    expect(result.findings?.[0]).toMatchObject({
      code: 'X_BUILD_FAILED',
      cause: 'docker --version exited 2',
      fix: 'x doctor --json && docker info',
    });
    expect(result.data).toMatchObject({ output: '--version refused' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test('--out overrides where a binary lands, and the default is .x/app', async () => {
  const dir = await buildRoot();
  try {
    await Bun.write(join(dir, 'apps/web/server.ts'), 'export {};\n');
    const { runner: a, ran: defaulted } = scriptedRunner();
    await buildCommand.run(buildContext(['build', '--target', 'binary'], dir, a));
    expect(defaulted.at(-1)).toContain(join(dir, '.x', 'app'));
    const { runner: b, ran: overridden } = scriptedRunner();
    await buildCommand.run(
      buildContext(['build', '--target', 'binary', '--out', '/tmp/x-build-out'], dir, b),
    );
    expect(overridden.at(-1)).toContain('/tmp/x-build-out');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

// #242: `x build --target static` wrote a partial site and said nothing about the difference.
// `.x/static/` looked complete, a screenshot tool was pointed at it, and "the island did not mount"
// was filed against a route that had never been in the artifact. Both renderers now say which
// routes are in it and why the rest are not.

const REPORT: StaticReport = {
  target: 'static',
  out: '/app/.x/static',
  buildId: 'b1',
  emitted: [
    { route: '/', path: '/', file: 'index.html' },
    { route: '/offline', path: '/offline', file: 'offline/index.html' },
  ],
  skipped: [
    {
      route: '/feed',
      surface: 'app',
      render: 'stream',
      reason: 'surface-forbids-static',
      why: 'app/ surface — server-rendered, not prerendered',
    },
    {
      route: '/pricing',
      surface: 'site',
      render: 'isr',
      reason: 'mode-revalidates',
      why: "render: 'isr' regenerates on a tag or ttl",
    },
  ],
  unmeasured: [
    { path: '/posts/new', reason: 'X_NO_CONTEXT: useContext() outside runWithContext()' },
  ],
  serviceWorkerWarnings: ['precache total 6.1 MB exceeds the 5 MB budget'],
};

test('a static build reports emitted and skipped, with a why per skipped route', () => {
  const built = buildResult({
    target: 'static',
    artifact: '/app/.x/static',
    command: ['bun', 'run', 'prerender.ts'],
    result: { ...exec(true), command: ['bun', 'run', 'prerender.ts'] },
    report: REPORT,
  });
  const payload = JSON.parse(renderJson(built)) as {
    data: { emitted?: readonly { route: string }[]; skipped?: readonly { why: string }[] };
  };
  expect(payload.data.emitted?.map((page) => page.route)).toEqual(['/', '/offline']);
  expect(payload.data.skipped?.map((route) => route.why)).toEqual([
    'app/ surface — server-rendered, not prerendered',
    "render: 'isr' regenerates on a tag or ttl",
  ]);
});

/**
 * `X_BUDGET_UNMEASURED`'s `fix:` is `x build --target static --json   # its "unmeasured" list says
 * why <url> could not be weighed`. This is the assertion that makes that sentence true: the list
 * was computed by `prerenderSite`, returned on the in-process `PrerenderReport`, and reached NO
 * output surface any `x` command produced — `buildResult` discards a successful subprocess's
 * stdout. An author ran the fix verbatim and got no `unmeasured` key and no reason.
 */
test('the fix line`s "unmeasured" list is a key this command actually prints', () => {
  const payload = JSON.parse(
    renderJson(
      buildResult({
        target: 'static',
        artifact: '/app/.x/static',
        command: ['bun', 'run', 'prerender.ts'],
        result: { ...exec(true), command: ['bun', 'run', 'prerender.ts'] },
        report: REPORT,
      }),
    ),
  ) as { data: { unmeasured?: readonly { path: string; reason: string }[] } };
  expect(payload.data.unmeasured).toEqual([
    { path: '/posts/new', reason: 'X_NO_CONTEXT: useContext() outside runWithContext()' },
  ]);
});

test('the HUMAN output says it too — a silent terminal is the same bug in a different costume', () => {
  const text = renderHuman(
    buildResult({
      target: 'static',
      artifact: '/app/.x/static',
      command: ['bun', 'run', 'prerender.ts'],
      result: { ...exec(true), command: ['bun', 'run', 'prerender.ts'] },
      report: REPORT,
    }),
  );
  // The route that produced the false bug report, and the reason it was never in the directory.
  expect(text).toContain('/feed');
  expect(text).toContain('app/ surface');
  expect(text).toContain('index.html');
  expect(text).toContain('built static');
  // Same three lists in both renderers, or the terminal reader is sent to `--json` for a fact the
  // finding told them this command reports.
  expect(text).toContain('unmeasured');
  // The precache ceiling, in the same table. `PrecacheManifest.warnings` was computed by
  // `@ultimat3/pwa` and read by nothing anywhere in the tree (#390) — a byte budget nobody could
  // see is a budget that is not one.
  expect(text).toContain('precache');
  expect(text).toContain('exceeds the 5 MB budget');
  expect(text).toContain('/posts/new');
});

test('a target with no inventory carries no emitted/skipped keys at all', () => {
  const payload = JSON.parse(
    renderJson(
      buildResult({
        target: 'docker',
        artifact: 'app:dev',
        command: ['docker', 'build'],
        result: exec(true),
      }),
    ),
  ) as { data: Record<string, unknown> };
  expect('emitted' in payload.data).toBe(false);
  expect('skipped' in payload.data).toBe(false);
});

test('a PREVIOUS build’s inventory is never reported as this one’s', async () => {
  const dir = await buildRoot();
  try {
    await Bun.write(join(dir, 'apps/web/prerender.ts'), 'export {};\n');
    await writeStaticReport(dir, { ...REPORT, buildId: 'stale' });
    // This runner spawns nothing real, so it writes no report — the stale one must not survive.
    const { runner } = scriptedRunner();
    const result = await buildCommand.run(
      buildContext(['build', '--target', 'static'], dir, runner),
    );
    expect(result.ok).toBe(true);
    expect((result.data as Record<string, unknown>)['emitted']).toBeUndefined();
    expect(await Bun.file(join(dir, STATIC_REPORT_FILE)).exists()).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

test('x build --target static reads the inventory the prerenderer just wrote', async () => {
  const dir = await buildRoot();
  try {
    await Bun.write(join(dir, 'apps/web/prerender.ts'), 'export {};\n');
    const runner: Runner = async (command) => {
      if (command.includes(join(dir, 'apps/web/prerender.ts'))) {
        await writeStaticReport(dir, { ...REPORT, out: join(dir, '.x', 'static') });
      }
      return { command, code: 0, ok: true, stdout: '', stderr: '', durationMs: 3 };
    };
    const result = await buildCommand.run(
      buildContext(['build', '--target', 'static'], dir, runner),
    );
    const data = result.data as { skipped?: readonly { route: string; reason: string }[] };
    expect(data.skipped?.map((route) => route.route)).toEqual(['/feed', '/pricing']);
    // Two causes, kept apart: an app/ route and an isr site/ route are not skipped for one reason.
    expect(data.skipped?.map((route) => route.reason)).toEqual([
      'surface-forbids-static',
      'mode-revalidates',
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

// Row l: a relative `--out` is the caller's path, typed from where they stand — not the app root.
test('a relative --out resolves against the cwd, never the app root', async () => {
  const dir = await buildRoot();
  try {
    await Bun.write(join(dir, 'apps/web/server.ts'), 'export {};\n');
    const { runner, ran } = scriptedRunner();
    const cwd = join(dir, 'apps', 'web');
    await buildCommand.run(
      buildContext(['build', '--target', 'binary', '--out', 'bin/app'], cwd, runner),
    );
    expect(ran.at(-1)).toContain(join(cwd, 'bin', 'app'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
