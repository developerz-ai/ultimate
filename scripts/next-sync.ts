#!/usr/bin/env bun
// Merge origin's `main` into `next` on the local branch `chore/next-sync`, resolving what needs no
// person: a major that already shipped from `next`, version stamps in a package.json, and bun.lock.
// It stops at any other conflict, and a re-run continues from there. It never pushes:
// `.github/workflows/next-sync.yml` runs it weekly, and a maintainer runs it on a blocked week.
//
//   bun run scripts/next-sync.ts [--json]

import { renderFixShellArg } from '../packages/core/src/error-render';
import { parseScriptArgs } from './lib/args';
import type { ScriptResult } from './lib/log';
import { report } from './lib/log';
import type { RunResult } from './lib/run';
import { LONG_RUN_TIMEOUT_MS, repoRoot, run } from './lib/run';
import { ScriptError } from './lib/script-error';
import { type Command, type Resolution, resolveMechanical } from './next-sync-resolve';
import { joinShipped, type ShippedMajor, shippedMajor } from './next-sync-shipped';

const SCRIPT = 'next-sync';
const CODE = 'X_NEXT_SYNC_BLOCKED';
const RERUN = 'bun run scripts/next-sync.ts';
/** Never `next` itself: resetting that name would drop a maintainer's unpushed commits. */
export const SYNC_BRANCH = 'chore/next-sync';
const NEXT = 'origin/next';
const MAIN = 'origin/main';
const MERGE_MAIN = 'chore(next): merge main into next';

/** `current`: `next` already holds `main`. `blocked`: a person resolves `files`, then re-runs. */
export type SyncState = 'current' | 'merged' | 'blocked';

export interface SyncData {
  readonly state: SyncState;
  readonly branch: string;
  readonly tip: string;
  readonly shipped?: ShippedMajor;
  readonly resolved: readonly string[];
  readonly files: readonly string[];
}

const failed = (cause: string, fix: string): ScriptError =>
  new ScriptError({ code: CODE, cause, fix });

const notRun = (out: RunResult): ScriptError =>
  failed(
    `\`${out.command.slice(0, 3).join(' ')}\` failed, so main is not merged into next: ${out.output.trim().slice(0, 400) || 'no output'}`,
    `git merge --abort; git status --short   # then: ${RERUN}`,
  );

async function sync(root: string, exec: Command): Promise<ScriptResult> {
  const git = (...args: readonly string[]): Promise<RunResult> => exec(['git', ...args]);
  const read = async (...args: readonly string[]): Promise<string> => {
    const out = await git(...args);
    if (!out.ok) throw notRun(out);
    return out.output.trim();
  };
  const holds = async (ancestor: string, tip: string): Promise<boolean> =>
    (await git('merge-base', '--is-ancestor', ancestor, tip)).ok;
  const merging = async (): Promise<boolean> =>
    (await git('rev-parse', '--quiet', '--verify', 'MERGE_HEAD')).ok;
  /** Whether the merge in progress is one a blocked run left: main, or a shipped major's join. */
  const ownMerge = async (): Promise<boolean> =>
    (await read('branch', '--show-current')) === SYNC_BRANCH &&
    ((await holds('MERGE_HEAD', MAIN)) ||
      ((await holds('MERGE_HEAD^1', NEXT)) && (await holds('MERGE_HEAD^2', MAIN))));

  if ((await read('ls-remote', '--heads', 'origin', 'refs/heads/next')) === '') {
    throw failed(
      'origin has no next branch, so there is nothing to keep in step with main',
      'git push origin origin/main:refs/heads/next',
    );
  }
  await read(
    'fetch',
    '--no-tags',
    'origin',
    '+refs/heads/next:refs/remotes/origin/next',
    '+refs/heads/main:refs/remotes/origin/main',
  );

  const resolved: string[] = [];
  /** Resolves the merge in progress and commits it; the files left when a person is needed. */
  const settle = async (message: string): Promise<readonly string[]> => {
    const conflicted = (await read('diff', '--name-only', '--diff-filter=U', '-z'))
      .split('\0')
      .filter((path) => path !== '');
    const outcome: Resolution = await resolveMechanical(root, conflicted, exec);
    if (outcome.failed !== undefined) throw notRun(outcome.failed);
    resolved.push(...outcome.resolved);
    if (outcome.left.length > 0) return outcome.left;
    await read('commit', '--quiet', '--message', message);
    return [];
  };
  const merge = async (ref: string, message: string): Promise<readonly string[]> => {
    const out = await git('merge', '--no-ff', '--message', message, ref);
    if (out.ok) return [];
    // A merge that stopped with no MERGE_HEAD never started: no conflict to hand to anyone.
    if (!(await merging())) throw notRun(out);
    return settle(message);
  };

  let left: readonly string[] = [];
  let shipped: ShippedMajor | undefined;
  if (await merging()) {
    if (!(await ownMerge())) {
      throw failed(
        'a merge this script did not begin is in progress, and it would be committed as main into next',
        `git status   # finish that merge (git commit) or drop it (git merge --abort), then: ${RERUN}`,
      );
    }
    left = await settle(MERGE_MAIN);
  } else {
    if ((await read('status', '--porcelain')) !== '') {
      throw failed(
        'the working tree has uncommitted changes, and the merge commit would carry them',
        'git stash --include-untracked && bun run scripts/next-sync.ts',
      );
    }
    const resuming =
      (await read('branch', '--show-current')) === SYNC_BRANCH && (await holds(NEXT, 'HEAD'));
    if (!resuming) await read('switch', '--quiet', '-C', SYNC_BRANCH, NEXT);
  }
  if (left.length === 0 && !(await holds(MAIN, 'HEAD'))) {
    shipped = await shippedMajor(read, MAIN);
    if (shipped !== undefined) {
      left = await merge(
        await joinShipped(read, shipped),
        `chore(next): next continues from ${shipped.version}`,
      );
    }
    if (left.length === 0) left = await merge(MAIN, MERGE_MAIN);
  }

  const tip = await read('rev-parse', 'HEAD');
  const unchanged = tip === (await read('rev-parse', NEXT));
  const state: SyncState = left.length > 0 ? 'blocked' : unchanged ? 'current' : 'merged';
  const data: SyncData = {
    state,
    branch: SYNC_BRANCH,
    tip,
    ...(shipped === undefined ? {} : { shipped }),
    resolved,
    files: left,
  };
  const lines = [
    ...(shipped === undefined
      ? []
      : [`  shipped   next up to ${shipped.tip.slice(0, 12)} is ${shipped.version} on main`]),
    ...resolved.map((path) => `  resolved  ${path}`),
    ...left.map((path) => `  conflict  ${path}`),
  ];
  if (state === 'blocked') {
    const files = left.map((path) => renderFixShellArg(path, '<file>')).join(' ');
    return {
      ok: false,
      script: SCRIPT,
      summary: `${left.length} file(s) need a person`,
      findings: [
        {
          code: CODE,
          cause: `main and next both changed ${left.join(', ')}, and no rule says which side stands`,
          fix: `git diff --diff-filter=U   # resolve each file by hand, then: git add ${files} && ${RERUN}`,
          at: left[0] ?? SCRIPT,
        },
      ],
      lines,
      data,
    };
  }
  return {
    ok: true,
    script: SCRIPT,
    summary:
      state === 'current'
        ? 'next already holds main'
        : `main is merged into next on ${SYNC_BRANCH}: git push origin ${SYNC_BRANCH}:next`,
    lines,
    data,
  };
}

/** The merge at `root`, as a result: a step that could not run is the refusal, never a stack trace. */
export async function nextSync(
  root: string,
  exec: Command = (command) => run(command, { cwd: root, timeoutMs: LONG_RUN_TIMEOUT_MS }),
): Promise<ScriptResult> {
  try {
    return await sync(root, exec);
  } catch (cause) {
    if (!(cause instanceof ScriptError)) throw cause;
    const findings = [cause.toFinding()];
    return { ok: false, script: SCRIPT, summary: 'main is not merged into next', findings };
  }
}

if (import.meta.main) {
  const args = parseScriptArgs(Bun.argv.slice(2), {
    names: [],
    values: [],
    refuse: (unknown, flags) => {
      const cause = `next-sync reads --json only, and was given --${unknown.join(', --')}`;
      const findings = [{ code: 'X_CLI_BAD_FLAG', cause, fix: `${RERUN} --json` }];
      return report(
        { ok: false, script: SCRIPT, summary: 'refused', findings },
        flags.get('json') === true,
      );
    },
  });
  report(await nextSync(repoRoot()), args.json);
}
