// `x build --target docker|binary|static|prebuilt` — no platform primitives. Deploy anywhere means
// "anywhere that runs a container or a binary"; nothing here knows the name of a cloud. `prebuilt`
// is the docker target's other half: the line the Dockerfile runs INSIDE the image build.

// why: `requireEntry` is synchronous and Bun's `Bun.file().exists()` is async; Bun ships no
// path API, and `join`/`resolve` build the entry and `--out` paths.
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { errorDocsUrl, frameworkVersion, UltimateError, VERSION_DEFINE } from '@ultimat3/core';
import { requireAppRoot } from './app-root';
import { BUILD_CAPTURE_ENV } from './build-capture-env';
import { buildSpec } from './cmd-build-spec';
import { DEFAULT_IMAGE } from './cmd-deploy-compose';
import { runVerify } from './cmd-verify';
import type { CliCommand, CommandContext } from './command';
import { externalArgs } from './compile-externals';
import { BadFlagError, UnknownCommandError } from './errors';
import type { ExecResult } from './exec';
import { execOutput } from './exec';
import { msg } from './messages';
import type { CommandResult } from './output';
import type { ParsedArgs } from './parse';
import { flagString } from './parse';
import { PREBUILT_DIR } from './serve-prebuilt-paths';
import { quoteArg } from './shell-quote';
import type { StaticReport } from './static-report';
import {
  readStaticReport,
  removeStaticReport,
  renderStaticReport,
  staticReportData,
} from './static-report';
import { measurePace } from './verify-pace';
import type { VerifyStepName } from './verify-step';

/**
 * A build target names an entry file the app does not have. `x build` refuses before it spawns the
 * builder: `bun build`'s own "module not found" says nothing about which file an Ultimate app is
 * supposed to own, and `docker build`'s says nothing about which target wanted it.
 */
export class BuildEntryMissingError extends UltimateError {
  constructor(input: { target: string; entry: string }) {
    super({
      code: 'X_BUILD_ENTRY_MISSING',
      cause: `x build --target ${input.target} builds from ${input.entry}, and the app does not have it`,
      fix: `x new scratch-app --dry-run --json   # its file list carries ${input.entry}; copy that file into this app`,
    });
  }
}

export const BUILD_TARGETS = ['docker', 'binary', 'static', 'prebuilt'] as const;

export type BuildTarget = (typeof BUILD_TARGETS)[number];

/** The targets whose builder is a subprocess. `prebuilt` is this process, inside `docker build`. */
export type SpawnedTarget = Exclude<BuildTarget, 'prebuilt'>;

export function readTarget(raw: string | undefined): BuildTarget {
  const targets: readonly string[] = BUILD_TARGETS;
  if (raw === undefined) return 'docker';
  if (targets.includes(raw)) return raw as BuildTarget;
  throw new UnknownCommandError({
    path: `build --target ${raw}`,
    known: BUILD_TARGETS,
    suggestion: 'build --target docker',
  });
}

/**
 * The one file each target builds from, app-root-relative and POSIX. One table, because `x build`
 * has to refuse a missing entry by name before it spawns anything, and the spawned command has to
 * name the same file — a second copy is how `binary` came to compile a path `x new` never wrote.
 */
// Null-prototype: a target that is not one of these reads `undefined`, never an `Object` member.
export const BUILD_ENTRY: Readonly<Record<BuildTarget, string>> = Object.assign(
  Object.create(null) as object,
  {
    docker: 'docker/Dockerfile',
    binary: 'apps/web/server.ts',
    static: 'apps/web/prerender.ts',
    // What boots from the store: an image with no server entry has nothing to prebuild for.
    prebuilt: 'apps/web/server.ts',
  } satisfies Record<BuildTarget, string>,
);

/** Absolute path of the target's entry, or the error that names the file and what writes it. */
export function requireEntry(root: string, target: BuildTarget): string {
  const entry = BUILD_ENTRY[target];
  const absolute = join(root, entry);
  if (!existsSync(absolute)) throw new BuildEntryMissingError({ target, entry });
  return absolute;
}

/**
 * One image for every role; ROLE selects behaviour at start, so there is one artifact to promote.
 * `BUILD_ID` is the manifest's own build id, passed as the build arg the scaffolded Dockerfile
 * declares: without it the image's `BUILD_ID` was empty and every role computed one at boot, so
 * two replicas of one image could disagree about the id their clients are served against.
 */
export function dockerArgs(root: string, tag: string, buildId: string): readonly string[] {
  return [
    'docker',
    'build',
    '-f',
    join(root, BUILD_ENTRY.docker),
    '--build-arg',
    `BUILD_ID=${buildId}`,
    '-t',
    tag,
    root,
  ];
}

/**
 * What `--platform` may name: Bun's own `--target` spellings, so the flag maps onto Bun's one to
 * one and an agent who knows Bun's list knows this one. Four, not Bun's every target — these are
 * the hosts the framework is tested on; a musl or baseline build is `bun build` by hand.
 */
export const BINARY_PLATFORMS = [
  'bun-linux-x64',
  'bun-linux-arm64',
  'bun-windows-x64',
  'bun-darwin-arm64',
] as const;

export type BinaryPlatform = (typeof BINARY_PLATFORMS)[number];

/** `--platform`, checked before the gate runs: an unknown value is a typo, never a guess. */
export function readPlatform(raw: string | undefined): BinaryPlatform | undefined {
  if (raw === undefined) return undefined;
  const known: readonly string[] = BINARY_PLATFORMS;
  if (known.includes(raw)) return raw as BinaryPlatform;
  throw new BadFlagError({
    flag: 'platform',
    command: 'build',
    reason: `${quoteArg(raw)} is not a platform x build compiles for — one of ${BINARY_PLATFORMS.join(', ')}`,
    fix: 'x build --target binary --platform bun-linux-x64',
  });
}

/**
 * The path the executable really lands at. Bun names a Windows executable `<out>.exe` — whether
 * `--platform bun-windows-x64` asked for it or the host is Windows and no platform was named — so
 * the `.exe` is appended HERE and passed to `--outfile`, and the path reported is the path written.
 */
export function binaryOutfile(
  out: string,
  platform: BinaryPlatform | undefined,
  host: string = process.platform,
): string {
  const windows = platform === undefined ? host === 'win32' : platform.startsWith('bun-windows-');
  return windows && !out.toLowerCase().endsWith('.exe') ? `${out}.exe` : out;
}

/**
 * The define answers `frameworkVersion()` for framework code BUNDLED into an executable, where no
 * `package.json` exists — the reason this target once compiled an artifact that could never boot,
 * and why `docker/Dockerfile`'s self-contained `x` still needs it. Here nothing framework is
 * bundled any more (`LAUNCHER_EXTERNALS`): `@ultimat3/core` loads from the app's `node_modules` and
 * reads its own manifest, so the define reaches no module of this graph. It stays as a pin on that
 * one version, this CLI's own — the packages release in lockstep and `x new` pins them together.
 *
 * `externalArgs()` is not optional either, and for the opposite reason: it names the one specifier
 * this graph must NOT resolve. `apps/web/server.ts` reaches `serve.ts`, which reaches the island
 * builder, which reaches `@babel/core` — whose `.cts`-config loader requires a package we
 * deliberately do not install. Bun 1.3 fails the compile on it. See `compile-externals.ts`.
 *
 * The two autoload flags are what make the binary a LAUNCHER at all. It imports the app tree it is
 * started in at run time — `app.config.ts`, then every module under `apps/*` — and a standalone
 * executable reads neither `package.json` nor `tsconfig.json` at run time by default (Bun:
 * `--compile-autoload-{package-json,tsconfig}`, both off). With no `package.json` the resolver
 * ignores `exports`, so every `@ultimat3/*` (`exports` → `./src/index.ts`) was
 * `Cannot find module '@ultimat3/core' from '<app>/app.config.ts'` and the binary never answered
 * `/healthz` — on Windows, where CI first ran it, and on Linux alike. With no `tsconfig.json` the
 * app's own `paths` aliases fail the same way. `e2e/binary-launch.e2e.test.ts` compiles and runs it.
 */
/**
 * The framework is resolved from the app tree at run time, never bundled into the binary. The app's
 * own modules import `@ultimat3/*` from its `node_modules` — they are loaded off disk, after the
 * build — so a bundled copy was a SECOND instance of every package: the app's `configureAuthenticator`
 * filled the disk copy's slot while the bundled server read its own, empty one (measured:
 * `X_CONFIG_INVALID … no authenticator is configured` on a scaffold that installs one), and every
 * registry split the same way. One instance is the one the app's imports reach.
 */
const LAUNCHER_EXTERNALS: readonly string[] = ['@ultimat3/*'];

export function binaryArgs(
  root: string,
  out: string,
  platform?: BinaryPlatform,
): readonly string[] {
  return [
    'bun',
    'build',
    '--compile',
    '--minify',
    ...(platform === undefined ? [] : ['--target', platform]),
    '--define',
    `${VERSION_DEFINE}=${JSON.stringify(frameworkVersion())}`,
    '--compile-autoload-package-json',
    '--compile-autoload-tsconfig',
    ...LAUNCHER_EXTERNALS.flatMap((specifier) => ['--external', specifier]),
    ...externalArgs(),
    join(root, BUILD_ENTRY.binary),
    '--outfile',
    out,
  ];
}

/** The module `staticArgs` preloads: the render loader, ahead of the script's whole graph. */
export const PRERENDER_PRELOAD = join(import.meta.dir, 'prerender-preload.ts');

export function staticArgs(root: string, out: string): readonly string[] {
  return [
    'bun',
    'run',
    '--preload',
    PRERENDER_PRELOAD,
    join(root, BUILD_ENTRY.static),
    '--out',
    out,
  ];
}

export function argsFor(
  target: SpawnedTarget,
  paths: {
    readonly root: string;
    readonly tag: string;
    readonly out: string;
    /** The docker target's `BUILD_ID` build arg — `appManifest(root)`'s own. */
    readonly buildId?: string;
    /** The binary target's `--platform`, as Bun's `--target`. */
    readonly platform?: BinaryPlatform;
  },
): readonly string[] {
  if (target === 'docker') return dockerArgs(paths.root, paths.tag, paths.buildId ?? 'dev');
  if (target === 'binary') return binaryArgs(paths.root, paths.out, paths.platform);
  return staticArgs(paths.root, paths.out);
}

/**
 * The static gate refused, so nothing was built. Reported under `build`, not `verify`: `command`
 * is the field an agent keys `--json` off, and answering `"verify"` sent it to re-run a gate it
 * never asked for while hiding that the build had not started. The steps and the summary are the
 * gate's own — they are what says which check to fix.
 */
export function preflightResult(verify: CommandResult): CommandResult {
  return { ...verify, command: 'build' };
}

/**
 * The build's result from the builder's, kept pure so the two things a reader acts on — the
 * summary line and the `--json` payload — are testable without spawning `docker`.
 *
 * `summary` used to be `msg('cli.build.done')` whatever the exit code, so a failed build printed
 * `✗ built docker`; and the builder's own logs went only into `lines`, which is declared human-only
 * and which `renderJson` drops — so CI, which runs `--json`, got the exit code and nothing to act
 * on. The output now rides in `data` and `lines` renders that same string.
 *
 * `report` is the static target's inventory, and BOTH renderers get it: `--json` is the house rule,
 * but an agent reading terminal output is the primary developer here, so a silent human path is the
 * same defect in a different costume. `lines` still carries nothing `data` does not (#242).
 */
export function buildResult(input: {
  readonly target: BuildTarget;
  readonly artifact: string;
  readonly command: readonly string[];
  readonly result: ExecResult;
  readonly report?: StaticReport;
  /** The binary target's `--platform`, when one was named. */
  readonly platform?: BinaryPlatform;
  /** What this build could not do and is green all the same. */
  readonly warnings?: readonly string[];
}): CommandResult {
  const { report, result, target, warnings = [] } = input;
  const output = result.ok ? '' : execOutput(result);
  return {
    ok: result.ok,
    command: 'build',
    summary: msg(result.ok ? 'cli.build.done' : 'cli.build.failed', { target }),
    findings: result.ok
      ? []
      : [
          {
            code: 'X_BUILD_FAILED',
            cause: `${input.command.join(' ')} exited ${result.code}`,
            // Static is the build `x verify`'s budgets step runs (plan 101, 21): `x verify` would be
            // the loop the reader came from, and this command's `data.output` is the builder's own.
            fix:
              target === 'docker'
                ? 'x doctor --json && docker info'
                : target === 'static'
                  ? 'x build --target static --json'
                  : 'x verify --json',
            docs: errorDocsUrl('X_BUILD_FAILED'),
          },
        ],
    data: {
      target,
      ...(input.platform === undefined ? {} : { platform: input.platform }),
      artifact: input.artifact,
      durationMs: result.durationMs,
      ...(result.ok ? {} : { output }),
      ...staticReportData(report),
      ...(warnings.length === 0 ? {} : { warnings }),
    },
    lines: [
      ...warnings.map((warning) => `! ${warning}`),
      ...(result.ok
        ? report === undefined
          ? []
          : renderStaticReport(report)
        : output.split('\n')),
    ],
  };
}

/** The flags only some targets read. */
const TARGET_SCOPED_FLAGS = [
  'tag', 'out', 'platform', 'preflight', 'capture', 'sitemap-lastmod-only',
] as const;

type TargetScopedFlag = (typeof TARGET_SCOPED_FLAGS)[number];

/** The optional flags each target READS. One table, so a flag cannot be read by one and ignored. */
const TARGET_FLAGS: ReadonlyMap<BuildTarget, readonly TargetScopedFlag[]> = new Map([
  ['docker', ['tag', 'preflight', 'sitemap-lastmod-only']],
  ['binary', ['out', 'platform', 'preflight']],
  ['static', ['out', 'preflight', 'capture']],
  // The boot reads ONE place, and the image holds no devDependencies to run a gate with.
  ['prebuilt', []],
]);

/** Why a target takes no `--<flag>`, in the words its refusal prints. */
const UNREAD_BECAUSE: Readonly<Record<TargetScopedFlag, string>> = {
  tag: 'only the docker target tags an image',
  out: 'the docker target writes an image, not a path',
  platform: 'only the binary target compiles an executable for a platform',
  preflight: 'the prebuilt target runs no gate: `x verify` ran before `docker build` was called',
  capture: 'only the static target photographs social cards',
  'sitemap-lastmod-only': 'only the docker target prepares git dates for an external image builder',
};

/**
 * A flag the chosen target never reads is refused before the gate runs. Accepted and dropped, it
 * printed a green build: `--out dist` on `docker` and `--tag` on `binary` read as if they landed.
 */
function refuseUnreadFlags(args: ParsedArgs, target: BuildTarget): void {
  for (const flag of TARGET_SCOPED_FLAGS) {
    if (!args.flags.has(flag) || TARGET_FLAGS.get(target)?.includes(flag) === true) continue;
    throw new BadFlagError({
      flag,
      command: 'build',
      reason:
        target === 'prebuilt' && flag !== 'preflight'
          ? `the prebuilt target writes ${PREBUILT_DIR}, the one place a container boots from, and takes no --${flag}`
          : `--target ${target} never reads it: ${UNREAD_BECAUSE[flag]}`,
      fix: `x build --target ${quoteArg(target)}`,
    });
  }
}

/**
 * `x build --target prebuilt`: the island chunks and compiled stylesheets, written by the process
 * `docker build` runs after the source is copied in. No gate and no subprocess — the image holds
 * no devDependencies to typecheck with, and `x verify` ran before `docker build` was called.
 *
 * A module that would not import fails the image build rather than warning into a build log
 * nobody reads: its stylesheets are missing from the store, and every pod would compile them.
 */
async function buildPrebuilt(root: string): Promise<CommandResult> {
  const started = Bun.nanoseconds();
  const { prebuildImage } = await import('./image-prepare');
  const built = await prebuildImage(root);
  const ok = built.findings.length === 0;
  return {
    ok,
    command: 'build',
    summary: msg(ok ? 'cli.build.done' : 'cli.build.failed', { target: 'prebuilt' }),
    findings: built.findings,
    data: {
      target: 'prebuilt',
      artifact: built.dir,
      durationMs: Math.round((Bun.nanoseconds() - started) / 1e6),
      islands: built.islands,
      stylesheets: built.stylesheets,
    },
    lines: [],
  };
}

/** The static steps `x build` runs before it builds, and `--no-preflight` leaves to the gate. */
export const PREFLIGHT_STEPS: readonly VerifyStepName[] = [
  'typecheck',
  'lint',
  'boundaries',
  'filesize',
  'package-shape',
  'errors',
];

export const buildCommand: CliCommand = {
  spec: buildSpec,
  async run(ctx: CommandContext): Promise<CommandResult> {
    const root = requireAppRoot('build', ctx.cwd).dir;
    const target = readTarget(flagString(ctx.args, 'target'));
    refuseUnreadFlags(ctx.args, target);
    if (ctx.args.flags.get('sitemap-lastmod-only') === true) {
      return (await import('./sitemap-lastmod-build')).prepareSitemapLastmod(root, ctx);
    }
    // Before the gate, not after: an entry the app does not have cannot be produced by a green
    // typecheck, and eight seconds of `tsc` ahead of "that file does not exist" is eight seconds
    // an agent spends on the wrong question.
    requireEntry(root, target);
    const platform = readPlatform(flagString(ctx.args, 'platform'));
    if (target === 'prebuilt') return buildPrebuilt(root);

    // Run static verify steps before building — unless the caller is the gate itself, which has
    // run those six steps already (`x verify`'s budgets step spawns `x build --no-preflight`), where
    // the preflight was the same ~17 s of typecheck/lint/scans paid twice per run. The default stays
    // safe: a bare `x build` never ships an artifact from a tree that does not typecheck.
    const preflight = ctx.args.flags.get('preflight') !== false;
    if (preflight) {
      const verifySteps = (await import('./cmd-verify')).VERIFY_STEPS.filter((step) =>
        PREFLIGHT_STEPS.includes(step.name),
      );
      const verifyResult = await runVerify(verifySteps, {
        root,
        runner: ctx.runner,
        env: ctx.env,
        pace: measurePace(),
      });
      if (!verifyResult.ok) {
        return preflightResult(verifyResult);
      }
    }

    // A relative `--out` is a path the caller typed from where they stand, so it resolves against
    // the cwd — against the root it landed somewhere else whenever `x build` ran from `apps/web`.
    const outFlag = flagString(ctx.args, 'out');
    const requested =
      outFlag === undefined
        ? join(root, '.x', target === 'static' ? 'static' : 'app')
        : resolve(ctx.cwd, outFlag);
    const out = target === 'binary' ? binaryOutfile(requested, platform) : requested;
    const tag = flagString(ctx.args, 'tag') ?? DEFAULT_IMAGE;
    // The docker target stamps the manifest's build id into the image, so no role derives one at
    // boot. The island chunks and stylesheets are the image build's own (`--target prebuilt`).
    const buildId =
      target === 'docker' ? await (await import('./image-prepare')).imageBuildId(root) : undefined;
    const command = argsFor(target, {
      root,
      tag,
      out,
      ...(buildId === undefined ? {} : { buildId }),
      ...(platform === undefined ? {} : { platform }),
    });
    // Removed BEFORE the builder runs, so a build that writes no inventory can never be reported
    // with the last one's: a stale emitted list is worse than none, because it reads as this run's.
    if (target === 'static') await removeStaticReport(root);
    // `--no-capture` reaches the app's own `prerender.ts` through the env (`build-capture-env.ts`).
    const capture = ctx.args.flags.get('capture') !== false;
    // After `imageBuildId` loaded the app: the pages dated are the route table's.
    const lastmod =
      target === 'binary'
        ? undefined
        : await (await import('./sitemap-lastmod-build')).lastmodForBuild(
            root,
            target === 'docker',
            ctx.runner,
          );
    const result = await ctx
      .runner(command, {
        cwd: root,
        ...(capture ? {} : { env: { [BUILD_CAPTURE_ENV]: 'off' } }),
      })
      .finally(() => lastmod?.release());
    // `prerenderSite` writes it; an app whose `apps/web/prerender.ts` does not call that writes no
    // `.x/build-stats.json` either, and `x verify`'s `budgets` step already reds that app with
    // `X_BUDGET_UNMEASURED` — so the absence needs no second code here.
    const report = target === 'static' && result.ok ? await readStaticReport(root) : undefined;
    return buildResult({
      target,
      artifact: target === 'docker' ? tag : out,
      command,
      result,
      ...(report === undefined ? {} : { report }),
      ...(platform === undefined ? {} : { platform }),
      ...(lastmod === undefined ? {} : { warnings: lastmod.warnings }),
    });
  },
};
