// `x new <name>` — a monorepo that already runs: auth, a seeded database, a 0kb landing page, a
// streaming dashboard, an admin app with MCP on, and an example feature slice with passing tests.
// Interactive-free: every choice is a flag with a default, because an agent cannot answer prompts.

// why: the target is a DIRECTORY, which `Bun.file().exists()` answers false for; Bun ships no
// path API, and `isAbsolute`/`join`/`resolve` place the new app.
import { existsSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { renderThrowable } from '@ultimat3/core';
import { AppNameInvalidError, appNameIssue } from './app-name';
import { dedupe } from './cmd-generate';
import { newSpec } from './cmd-new-spec';
import { targetConflict } from './cmd-new-target';
import type { CliCommand, CommandContext } from './command';
import { invocationOf } from './command';
import { browserProbe, browserWarnings } from './doctor-browser';
import { AppNameEmptyError, AppNameIsPathError, MissingPositionalError } from './errors';
import type { Runner } from './exec';
import { withDeclaredExercises } from './generate-exercise';
import { reproducedFlags } from './invocation-flags';
import { msg } from './messages';
import { type NewShape, readShape } from './new-shapes';
import { runShapeGenerators } from './new-shapes-generate';
import type { CommandResult } from './output';
import { flagBool, flagString } from './parse';
import { posixRelative } from './posix-path';
import { withRegistryLines } from './registry-lines';
import { quoteArg } from './shell-quote';
import type { GeneratedFile } from './templates';
import { appFiles, names, repoFiles, resourceFiles } from './templates';
import { applyOverlay, SHAPE_OVERLAYS } from './templates/shapes';
import { loadVersion } from './version-loader';
import { writeGenerated } from './write-generated';

export interface NewAppOptions {
  readonly name: string;
  /** The example feature slice. `--no-example` gives the same shape with an empty app/. */
  readonly example: boolean;
  /** `--shape`: an overlay over the scaffold below (`templates/shapes/`); absent is the default. */
  readonly shape?: NewShape | undefined;
  /**
   * The directory the app lands in. Hashed into the test stack's compose project and ports, so two
   * checkouts of one name never share a stack; absent (a pure plan, the codemods' render), the
   * bytes are the ones every earlier scaffold wrote.
   */
  readonly root?: string | undefined;
}

/** `--no-git`'s `problem`, matched rather than re-spelled where the report decides on a line. */
export const SKIPPED = 'skipped by --no-git';

/**
 * What `git init && git add -A && git commit` did, reported on `data.git` either way.
 *
 * A type alias and not an `interface`, because it IS `CommandResult.data`: an interface has no
 * implicit index signature, so it is not assignable to `JsonValue` and the `--json` contract would
 * not compile (TS2322).
 */
export type RepositoryInit = {
  readonly initialized: boolean;
  readonly committed: boolean;
  /**
   * Why not — `null` when both halves ran. Required rather than optional, so `data.git` has one
   * shape for a machine reading `--json`: a key that appears only on failure is a key every
   * consumer has to guess at. Never a raw thrown value; `renderThrowable` writes it.
   */
  readonly problem: string | null;
};

/**
 * Plain `git init`, with no `--initial-branch`: that flag is git 2.28+, and a scaffold that failed
 * on an older git would trade a working tree for a branch name. The repository takes whatever
 * `init.defaultBranch` this machine already agreed on.
 */
const GIT_STEPS: readonly (readonly string[])[] = [
  ['git', 'init'],
  ['git', 'add', '-A'],
  ['git', 'commit', '-m', 'x new'],
];

/** What `--no-git` records, so `data.git` has the same shape whichever way the flag went. */
const NO_GIT: RepositoryInit = { initialized: false, committed: false, problem: SKIPPED };

/** `--force` into a directory that already existed: its files are not ours to commit. */
const PRE_EXISTING: RepositoryInit = {
  initialized: false,
  committed: false,
  problem: 'the directory already existed, so nothing was committed — its files are yours',
};

/** Every flag the caller set, in the spelling that reproduces it (`invocation-flags.ts`). */
const callerFlags = (ctx: CommandContext): readonly string[] =>
  reproducedFlags(newCommand.spec, ctx.args);

/**
 * A scaffold is a REPOSITORY, because three surfaces of this CLI already assume one and answered
 * `not a git repository` in a fresh app: `x affected`, `x ci` and `x pr`. It was four —
 * `X_ROUTE_FILE_INVALID`'s `fix:` was a `git mv` that exits 128 with no `.git` to run in, and that
 * one is now a plain `mv -n` (`packages/render/src/registry.ts`) rather than a reason to init.
 *
 * It never fails `x new`. The command's job is the tree, that tree is on disk by the time this
 * runs, and a box with no `git` or no configured `user.email` would otherwise get an app it cannot
 * see — so the outcome is DATA, and a failure is one line naming the commands to run by hand.
 */
export async function initRepository(runner: Runner, dir: string): Promise<RepositoryInit> {
  let initialized = false;
  for (const command of GIT_STEPS) {
    try {
      const result = await runner(command, { cwd: dir });
      if (!result.ok) {
        const detail = (result.stderr.trim() || result.stdout.trim()).split('\n')[0] ?? '';
        return { initialized, committed: false, problem: `${command.join(' ')}: ${detail}` };
      }
    } catch (error) {
      // The thrown value is genuinely unknown — `exec` refuses a missing program by throwing —
      // and core's renderer is the one spelling that cannot itself throw on a hostile `toString`.
      return { initialized, committed: false, problem: renderThrowable(error) };
    }
    initialized = true;
  }
  return { initialized: true, committed: true, problem: null };
}

/** git's refusal of a commit on a box with no `user.name` / `user.email` configured. */
const NO_IDENTITY = /Author identity unknown|Please tell me who you are|empty ident/i;

/**
 * The commands that finish what `initRepository` could not: no `git init` once `.git` exists, and
 * the identity first when that is what refused, or the pasted commit fails the same way.
 */
export function repositoryFix(git: RepositoryInit): string {
  const commit = "git add -A && git commit -m 'x new'";
  if (!git.initialized) return `git init && ${commit}`;
  return NO_IDENTITY.test(git.problem ?? '')
    ? `git config user.name '<your name>' && git config user.email '<you@example.com>' && ${commit}`
    : commit;
}

/** `path` relative to `cwd` when it lies under it, else absolute — never a `../../` walk. */
const displayPath = (cwd: string, path: string): string => {
  const rel = posixRelative(cwd, path);
  return rel === '' || rel.startsWith('..') || isAbsolute(rel) ? path : rel;
};

/** The `cd` operand of the next-steps line: the target as typed from `cwd`, pasteable verbatim. */
const cdTarget = (cwd: string, target: string): string => quoteArg(displayPath(cwd, target));

/** The `x g` lines a shape runs once its files are written, as a reader would type them. */
const shapeGenerateLines = (shape: NewShape): readonly string[] =>
  (SHAPE_OVERLAYS[shape].generate ?? []).map((argv) => ['x', 'g', ...argv].join(' '));

/**
 * Pure: the complete file list for a new app, so `--dry-run` and the test see the same thing. The
 * registries take their one-entry-per-line shape last: a shape's overlay edits the lists as the
 * templates print them.
 */
export function planNewApp(options: NewAppOptions): readonly GeneratedFile[] {
  return planFiles(options).map((file) =>
    typeof file.contents === 'string' && file.merge === undefined
      ? { ...file, contents: withRegistryLines(file.path, file.contents) }
      : file,
  );
}

function planFiles(options: NewAppOptions): readonly GeneratedFile[] {
  if (options.shape !== undefined) {
    const overlay = SHAPE_OVERLAYS[options.shape];
    const base = planFiles({ name: options.name, example: overlay.example, root: options.root });
    // Merge-aware, as below: a shape's catalog keys land in the one catalog the base wrote.
    return withDeclaredExercises(dedupe(applyOverlay(base, overlay, names(options.name))));
  }
  const app = names(options.name);
  const files: GeneratedFile[] = [
    ...repoFiles(app, loadVersion(), options.example, options.root),
    ...appFiles(app, options.example),
  ];
  if (options.example) {
    files.push(
      ...resourceFiles('post', {
        surfaceDir: 'apps/web/app',
        feature: 'post',
        // The package `repoFiles` just named: the slice's `repo.ts` imports the typed handle from it.
        dbModule: `@${app.kebab}/db`,
        // And the catalog package beside it: every component the slice writes reads its strings
        // through `useT()` from the module that registers them — the idiom `x g resource` writes
        // into this same app, so the scaffold shows one way and not two (issue #249).
        catalogModule: `@${app.kebab}/i18n`,
        // `appFiles` above writes `apps/web/shared/shell.tsx`, so the page sits in the app frame —
        // the same answer `x g resource` reads off the disk of this app afterwards.
        shell: true,
      }),
    );
  }
  // `repoFiles`' own catalog entry and the example resource's both target the same flat catalog
  // file, so this has to be the merge-aware dedupe — the one `cmd-generate.ts` uses for `x g` —
  // or the second contributor's keys would silently vanish instead of landing in the one file.
  // And each contract test's entry in `apps/web/exercise.ts`, the one file it reads it from.
  return withDeclaredExercises(dedupe(files));
}

export interface WrittenApp {
  readonly dir: string;
  readonly files: readonly string[];
}

/**
 * Every byte it writes is in `planNewApp`, so `--dry-run` and the disk cannot disagree.
 *
 * It writes NO migration and no `.hash`: `x db gen` is the one writer of `packages/db/migrations`,
 * and it writes `.sql`, `.snapshot.json` and `.hash` together. A scaffold that wrote a `.hash` for
 * a migration whose snapshot never existed is what made the app's first two database commands
 * refuse each other — `x db migrate` naming `x db gen`, and `x db gen` refusing a sidecar version
 * control never had. The consequence is deliberate: `x verify`'s `drift` step is red on a pristine
 * scaffold until `x db gen "initial"` runs — which `bun run setup` does, and which is what
 * `cli.new.done` tells the author to run.
 */
export async function writeNewApp(target: string, options: NewAppOptions): Promise<WrittenApp> {
  const files = planNewApp(options);
  // In order, so a link's target (`CLAUDE.md` before `AGENTS.md`) is on disk when it lands.
  for (const file of files) await writeGenerated(target, file);
  return { dir: target, files: files.map((file) => file.path) };
}

function parentDir(cwd: string, dirFlag: string | undefined): string {
  if (dirFlag === undefined) return cwd;
  return isAbsolute(dirFlag) ? dirFlag : join(cwd, dirFlag);
}

/** A walk from the end, never `/[\\/]+$/`: that retried from every separator, quadratic on a run. */
function withoutTrailingSeparators(path: string): string {
  let end = path.length;
  while (end > 0 && (path[end - 1] === '/' || path[end - 1] === '\\')) end -= 1;
  return path.slice(0, end);
}

/**
 * The `--dir`/name split of a positional that is really a path, or `undefined` when it is a name.
 *
 * Separator-agnostic: a Windows path pasted into a shell here is the same mistake, and `\` is not
 * a character any app name may hold either.
 */
export function appNamePath(raw: string): { parent: string; base: string } | undefined {
  if (!/[\\/]/.test(raw)) return undefined;
  const trimmed = withoutTrailingSeparators(raw);
  const segments = trimmed.split(/[\\/]+/).filter((segment) => segment.length > 0);
  const base = segments.at(-1) ?? 'myapp';
  const parent = withoutTrailingSeparators(trimmed.slice(0, trimmed.lastIndexOf(base)));
  // `x new ./shop` and `x new shop/` both name the directory the caller is already in; `/shop`
  // names the root, which is a directory and not "here".
  if (parent !== '' && parent !== '.') return { parent, base };
  return { parent: /^[\\/]/.test(trimmed) ? '/' : '.', base };
}

export const newCommand: CliCommand = {
  spec: newSpec,
  async run(ctx: CommandContext): Promise<CommandResult> {
    const raw = ctx.args.positionals[0];
    // The class, not a hand-built finding with the same code: `MissingPositionalError` is what
    // names the missing POSITIONAL, and a finding assembled here is a second, unenforced copy of
    // a cause the class already writes — one that said "x new needs a name" and not what a name is.
    if (raw === undefined) {
      throw new MissingPositionalError({
        command: 'new',
        positional: 'name',
        // Never the literal `x new`: this command is also the whole of `bunx create-ultimate`,
        // which runs BEFORE `x` exists — so the one instruction the reader was given named a
        // binary they had not installed yet.
        example: `${invocationOf(ctx, 'new')} myapp`,
      });
    }
    // Before `names()`, which is what makes this reachable at all: it slugifies a path into one
    // kebab-case directory name, so `/srv/apps/shop` becomes `srv-apps-shop` inside the cwd and
    // the scaffold lands somewhere nobody asked for. `--dir` is the flag that takes a path.
    const path = appNamePath(raw);
    if (path !== undefined) {
      throw new AppNameIsPathError({ name: raw, invocation: invocationOf(ctx, 'new'), ...path });
    }
    const app = names(raw);
    if (app.kebab === '') {
      throw new AppNameEmptyError({
        name: raw,
        invocation: invocationOf(ctx, 'new'),
        flags: callerFlags(ctx),
      });
    }
    // After the slug exists and before anything is planned: the slug is `app.config.ts`'s `name`,
    // and a name core's `defineConfig` refuses is an app that throws at its own first import.
    const issue = appNameIssue(app.kebab);
    if (issue !== undefined) {
      throw new AppNameInvalidError({
        name: raw,
        slug: app.kebab,
        issue,
        invocation: invocationOf(ctx, 'new'),
        flags: callerFlags(ctx),
      });
    }
    const target = resolve(parentDir(ctx.cwd, flagString(ctx.args, 'dir')), app.kebab);
    // Before the target is touched: a refused shape writes nothing, `--dry-run` included.
    const shape = readShape(ctx.args, invocationOf(ctx, 'new'), app.kebab);
    const options: NewAppOptions = {
      name: raw,
      example: ctx.args.flags.get('example') !== false,
      shape,
      root: target,
    };

    if (flagBool(ctx.args, 'dry-run')) {
      const files = planNewApp(options);
      return {
        ok: true,
        command: 'new',
        summary: msg('cli.new.dryRun', {
          name: app.kebab,
          dir: target,
          cd: cdTarget(ctx.cwd, target),
        }),
        data: {
          dir: target,
          files: files.map((file) => file.path),
          // What a real run then runs in the app, so a dry run names the files it cannot plan.
          ...(shape === undefined ? {} : { generate: shapeGenerateLines(shape) }),
          dryRun: true,
        },
        // Where each file WOULD land, as the caller would reach it: relative to the cwd, `--dir`
        // included — `${app.kebab}/…` named the wrong place whenever `--dir` was set.
        lines: files.map((file) =>
          msg('cli.file.added', { path: displayPath(ctx.cwd, join(target, file.path)) }),
        ),
      };
    }
    // The invocation the caller ran, with every flag it set: dropping `--dir` wrote a second app
    // into the cwd, and the literal `x` is not installed under create-ultimate.
    const conflict = targetConflict({
      target,
      slug: app.kebab,
      force: flagBool(ctx.args, 'force'),
      invocation: invocationOf(ctx, 'new'),
      flags: callerFlags(ctx),
      planned: planNewApp(options).map((file) => file.path),
    });
    if (conflict !== undefined) return conflict;
    // Read BEFORE writing: `--force` into a directory that already held files must never
    // `git add -A && git commit` them — they are the user's, and `x new` did not write them.
    const existed = existsSync(target);
    const written = await writeNewApp(target, options);
    // Before the first commit, so the repository starts with what the shape's generators wrote.
    const generated =
      shape === undefined
        ? []
        : await runShapeGenerators(ctx, shape, target, SHAPE_OVERLAYS[shape].generate ?? []);
    const git =
      ctx.args.flags.get('git') === false
        ? NO_GIT
        : existed
          ? PRE_EXISTING
          : await initRepository(ctx.runner, target);
    const files = [...new Set([...written.files, ...generated])];
    const lines = [msg('cli.new.wrote', { count: files.length, dir: target })];
    if (git.problem !== null && git.problem !== SKIPPED && git !== PRE_EXISTING) {
      lines.push(
        msg(git.initialized ? 'cli.new.uncommitted' : 'cli.new.noRepository', {
          problem: git.problem,
        }),
      );
      // Raw, unlike the two prose lines around it: this one is an instruction to run verbatim, and
      // a translated command is a broken one (`packages/cli/CLAUDE.md`).
      lines.push(`  run: cd ${quoteArg(target)} && ${repositoryFix(git)}`);
    }
    // The gate drives a browser, and a minute into the first `bun run verify` is late to hear that
    // this machine has none.
    const browser = await browserProbe(target, ctx.env);
    const install = browserWarnings(browser).length === 0 ? null : (browser?.install ?? null);
    if (install !== null) lines.push(msg('cli.doctor.browserMissing', { install }));
    return {
      ok: true,
      command: 'new',
      summary: msg('cli.new.done', { name: app.kebab, cd: cdTarget(ctx.cwd, target) }),
      data: {
        dir: written.dir,
        files,
        git,
        browser: { path: browser?.path ?? null, e2eRequired: browser?.required ?? false, install },
      },
      lines,
    };
  },
};
