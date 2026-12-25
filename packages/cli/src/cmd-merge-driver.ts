// `x merge-driver`: `install` writes the two git drivers into this clone, `run` is the one git
// calls for a registry both sides changed. Exit 0 is "merged"; anything else leaves the file holding
// its remaining conflict markers and git reporting it as conflicted, as for any text merge.

// why: Bun ships no path resolver, and git answers its common directory relative to the cwd.
import { resolve } from 'node:path';
import { errorDocsUrl } from '@ultimat3/core';
import { mergeDriverSpec } from './cmd-merge-driver-spec';
import type { CliCommand, CommandContext } from './command';
import { failed, ok } from './command';
import { MissingPositionalError } from './errors';
import { mergeCatalogText } from './merge-driver-catalog';
import { driverConfig, gitPrefix } from './merge-driver-config';
import { conflictsLeft, resolveAdditions } from './merge-driver-lines';
import { UNMERGED_FIX } from './merge-state';
import type { CommandResult, Finding } from './output';
import { quoteArg } from './shell-quote';

const NAME = mergeDriverSpec.name;

/** Git's own answer when another process holds the config's lock: nothing was written. */
const LOCK_LOST = 255;

/**
 * How long one key is tried for while its lock is held: a `git config` holds it for a few ms. Time and
 * never a count of tries: git 2.56 waits a second for the lock by itself (`core.configLockTimeout`)
 * where 2.54 answers at once, and forty tries were two seconds under the one and forty under the other.
 */
const LOCK_WAIT_MS = 4_000;

/**
 * One key, set only when it does not hold `value` already: the worktrees of one clone share
 * `.git/config`, git hardly waits for its lock, and a setup script runs this in several at once. So a
 * lost lock reads the key again (the run that held it was writing these same values) and asks again
 * for the next key, which that run may not have reached. `undefined` when the key holds the value.
 */
async function setOnce(
  ctx: CommandContext,
  key: string,
  value: string,
  random: () => number = Math.random,
) {
  const git = (...args: readonly string[]) =>
    ctx.runner(['git', 'config', '--local', ...args], { cwd: ctx.cwd });
  const started = performance.now();
  for (;;) {
    const held = await git('--get', key);
    if (held.ok && held.stdout === `${value}\n`) return undefined;
    const set = await git(key, value);
    if (set.ok) return undefined;
    const waited = performance.now() - started;
    if (set.code !== LOCK_LOST || waited >= LOCK_WAIT_MS) return set.stderr.trim();
    // Spread out, so runs that collided once do not collide again in step.
    await Bun.sleep(25 + random() * 50);
  }
}

/** What clears the refusal: a lock still there after the wait was left by a git that was killed. */
async function unsetFix(ctx: CommandContext): Promise<string> {
  const found = await ctx.runner(['git', 'rev-parse', '--git-common-dir'], { cwd: ctx.cwd });
  const lock = resolve(ctx.cwd, found.stdout.trim(), 'config.lock');
  return found.ok && (await Bun.file(lock).exists())
    ? `rm ${quoteArg(lock)}   # with no git running in this clone; then bunx x merge-driver install`
    : 'bunx x merge-driver install';
}

async function install(ctx: CommandContext): Promise<CommandResult> {
  const prefix = await gitPrefix(ctx.cwd, ctx.runner);
  if (prefix === undefined) {
    return ok(NAME, 'not a git checkout: no merge drivers to install', {
      data: { installed: false },
    });
  }
  for (const [key, value] of driverConfig(prefix)) {
    const refused = await setOnce(ctx, key, value);
    if (refused !== undefined) {
      return failed(NAME, `could not set ${key}`, {
        findings: [
          {
            code: 'X_MERGE_DRIVER_UNSET',
            cause: `git config refused ${key}: ${refused}`,
            fix: await unsetFix(ctx),
            docs: errorDocsUrl('X_MERGE_DRIVER_UNSET'),
            at: '.git/config',
          },
        ],
      });
    }
  }
  return ok(NAME, 'merge drivers installed for this clone', { data: { installed: true } });
}

const conflictFinding = (path: string, cause: string): Finding => ({
  code: 'X_MERGE_UNRESOLVED',
  cause,
  fix: UNMERGED_FIX,
  docs: errorDocsUrl('X_MERGE_UNRESOLVED'),
  at: path,
});

async function run(ctx: CommandContext): Promise<CommandResult> {
  const [base, ours, theirs, path] = ctx.args.positionals;
  if (base === undefined || ours === undefined || theirs === undefined || path === undefined) {
    throw new MissingPositionalError({
      command: 'merge-driver run',
      positional: 'base> <ours> <theirs> <path',
      example: 'bunx x merge-driver install   # git passes these four itself, once installed',
    });
  }
  const text = (file: string): Promise<string> => Bun.file(file).text();
  if (path.endsWith('.json')) {
    const merged = mergeCatalogText(await text(base), await text(ours), await text(theirs));
    if (merged !== undefined) {
      await Bun.write(ours, merged);
      return ok(NAME, `${path}: merged both sides' keys`, { data: { path, conflicts: 0 } });
    }
  }
  const labels = ['-L', 'ours', '-L', 'base', '-L', 'theirs'];
  const argv = ['git', 'merge-file', '-p', '--diff3', ...labels, ours, base, theirs];
  const merge = await ctx.runner(argv, { cwd: ctx.cwd });
  // A positive exit is how many conflicts it left; git's own failures are negative, so 255 here.
  if (merge.code < 0 || merge.code > 127) {
    return failed(NAME, `${path}: git merge-file failed`, {
      findings: [conflictFinding(path, `git merge-file refused ${path}: ${merge.stderr.trim()}`)],
    });
  }
  const resolved = path.endsWith('.json')
    ? { text: merge.stdout, conflicts: merge.code }
    : resolveAdditions(merge.stdout);
  const result = resolved.text;
  // Never exit 0 over a marker: git then records a clean merge of a file that still holds one.
  const conflicts = conflictsLeft(result, resolved.conflicts, merge.code);
  await Bun.write(ours, result);
  if (conflicts === 0) {
    return ok(NAME, `${path}: merged both sides' additions`, { data: { path, conflicts } });
  }
  const cause = `${path}: both branches changed the same existing lines (${conflicts} conflict(s))`;
  return failed(NAME, cause, { findings: [conflictFinding(path, cause)] });
}

export const mergeDriverCommand: CliCommand = {
  spec: mergeDriverSpec,
  run: (ctx) => (ctx.args.subcommand === 'install' ? install(ctx) : run(ctx)),
};
