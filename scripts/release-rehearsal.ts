#!/usr/bin/env bun
// Before a release is cut: does the unreleased tree upgrade a REAL app? Each `--app` is cloned at
// its committed HEAD, checked as it stands, hopped to this tree (packed as a publish would pack it,
// served on loopback) by this tree's own `x upgrade`, and checked again. Only what is NEW is a
// finding. An operator command and never a gate step: it reads apps this repository does not hold.
//
//   bun run scripts/release-rehearsal.ts --app <dir> [--app <dir>…] [--keep] [--json]

// why: Bun has no synchronous existence check and no recursive mkdir or remove.
import { existsSync, mkdirSync, rmSync } from 'node:fs';
// why: Bun exposes no path-join primitive.
import { join, resolve } from 'node:path';
import { HEAVY_DIR_ENV, HEAVY_HOLD_ENV } from '../packages/cli/src/heavy-env';
import { killUpgradeTree, stopChildrenOnSignal } from '../packages/cli/src/upgrade-signals';
import { STEP_TAG_ENV } from '../packages/cli/src/verify-deadline';
import { APP_CONFIG_FILE } from '../packages/core/src/app-dir';
import { tempTree } from '../packages/testing/src/temp-tree';
import { flagBool, parseScriptArgs, type ScriptArgs } from './lib/args';
import type { ScriptResult } from './lib/log';
import { report } from './lib/log';
import type { AppReport, Rehearsal } from './lib/rehearsal-app';
import { rehearseApp } from './lib/rehearsal-app';
import type { Subject } from './lib/rehearsal-checks';
import { readBytes, runChecks, runDoctor } from './lib/rehearsal-checks';
import type { AppSource, Env } from './lib/rehearsal-clone';
import { appSource, changesIn, cloneApp, commitClone, installDirs } from './lib/rehearsal-clone';
import { hopTo } from './lib/rehearsal-hop';
import type { PackedTree } from './lib/rehearsal-pack';
import { packTree, requireDisk } from './lib/rehearsal-pack';
import { appFindings, appLines } from './lib/rehearsal-report';
import { LONG_RUN_TIMEOUT_MS, repoRoot, run } from './lib/run';
import { ScriptError } from './lib/script-error';
import { strangerChild } from './lib/stranger-env';
import { loopbackEntries, purgeLoopbackEntries } from './upgrade-fixtures-cache';
import { scopeLine } from './upgrade-fixtures-packument';
import { serveScope } from './upgrade-fixtures-registry';

const SCRIPT = 'release-rehearsal';

const badFlag = (cause: string): ScriptError =>
  new ScriptError({
    code: 'X_CLI_BAD_FLAG',
    cause,
    fix: 'bun run scripts/release-rehearsal.ts --app ../my-app --json',
  });

/** Every `--app`, in the order given: the one flag here that repeats, so it is read off `argv`. */
export function appDirs(args: ScriptArgs): readonly string[] {
  const dirs = args.argv.flatMap((word, index) => {
    if (word.startsWith('--app=')) return [word.slice('--app='.length)];
    return word === '--app' ? [args.argv[index + 1] ?? ''] : [];
  });
  if (args.positionals.length > 0) {
    throw badFlag(
      `${args.positionals.join(', ')} follows no flag: each app is its own --app <dir>`,
    );
  }
  if (dirs.length === 0) throw badFlag('no --app was given, and there is no default app');
  if (dirs.some((dir) => dir === '' || dir.startsWith('--'))) {
    throw badFlag('--app needs a directory');
  }
  return [...new Set(dirs.map((dir) => resolve(dir)))];
}

const say = (text: string): void => {
  process.stderr.write(`${SCRIPT}: ${text}\n`);
};

/** The throwaway home's npm config (`strangerHome` makes `home/`): where a hop's scope line goes. */
const npmrcOf = (work: string): string => join(work, 'home', '.npmrc');

/**
 * What every child runs in: the allowlist and a throwaway home, no test service and so no database
 * URL, this run's tag, and the machine queue's hold — a child that lost it would wait for its parent.
 */
const childEnv = (work: string, tag: string): Record<string, string> => {
  // What an app's tests leave in the temp root goes with this run's directory.
  const temp = join(work, 'tmp');
  mkdirSync(temp);
  const kept = [HEAVY_DIR_ENV, HEAVY_HOLD_ENV].flatMap((key): [string, string][] => {
    const value = Bun.env[key];
    return value === undefined ? [] : [[key, value]];
  });
  return strangerChild(Bun.env, [], work, {
    warmCache: true,
    set: {
      ...Object.fromEntries(kept),
      [STEP_TAG_ENV]: tag,
      TMPDIR: temp,
      // The home's own, empty but during a hop: a project `.npmrc` would dirty the tree it upgrades.
      NPM_CONFIG_USERCONFIG: npmrcOf(work),
    },
  });
};

interface World {
  readonly root: string;
  readonly work: string;
  readonly env: Env;
  readonly tree: PackedTree;
}

/** One app's clone, installed as committed, with the hop and the checks bound to it. */
async function prepareApp(world: World, source: AppSource, into: string): Promise<Rehearsal> {
  const { env, tree, work } = world;
  requireDisk(work);
  mkdirSync(into, { recursive: true });
  const root = await cloneApp(source, into, world.root, env);
  const locked = [root, join(into, 'clone')].some((dir) => existsSync(join(dir, 'bun.lock')));
  for (const cwd of installDirs(into, root)) {
    const install = await run(
      [process.execPath, 'install', ...(locked ? ['--frozen-lockfile'] : [])],
      { cwd, env, timeoutMs: LONG_RUN_TIMEOUT_MS },
    );
    if (!install.ok) {
      throw new ScriptError({
        code: 'X_REHEARSAL_UNBUILT',
        cause: `${source.dir}: bun install of the committed app failed: ${install.output.slice(-600)}`,
        fix: 'bun install --frozen-lockfile   # in a fresh clone of the app',
      });
    }
  }
  const subject: Subject = { root, app: existsSync(join(root, APP_CONFIG_FILE)), env };
  return {
    root,
    gated: subject.app,
    check: (named) => runChecks(subject, named),
    doctor: () => runDoctor(subject),
    bytes: () => readBytes(root),
    changes: (named) => changesIn(root, env, named),
    async hop() {
      await commitClone(root, env, 'rehearsal: after the checks');
      const npmrc = npmrcOf(work);
      const scope = serveScope({ kind: 'head', packed: tree.packed }, join(work, 'packuments'));
      try {
        await Bun.write(npmrc, scopeLine(scope.url));
        return await hopTo(root, tree.target, env);
      } finally {
        rmSync(npmrc, { force: true });
        scope.stop();
      }
    },
  };
}

export const rehearsalResult = (
  tree: Pick<PackedTree, 'target' | 'stamped' | 'findings'>,
  apps: readonly AppReport[],
  asked: number,
): ScriptResult => {
  const findings = [...tree.findings, ...apps.flatMap(appFindings)];
  const clean = apps.filter((app) => appFindings(app).length === 0).length;
  return {
    ok: findings.length === 0,
    script: SCRIPT,
    summary: `${String(clean)} of ${String(asked)} app(s) reach ${tree.target} (this tree, stamped ${tree.stamped}) with nothing newly red`,
    findings,
    lines: apps.flatMap(appLines),
    data: { target: tree.target, stamped: tree.stamped, apps },
  };
};

async function rehearse(args: ScriptArgs): Promise<ScriptResult> {
  const keep = flagBool(args, 'keep');
  const dirs = appDirs(args);
  const root = repoRoot();
  // The platform temp root, never this checkout: a clone inside it resolves a package it forgot to
  // declare from the framework's own node_modules, and answers green.
  const scratch = tempTree(`${SCRIPT}-`);
  const work = scratch.path;
  const tag = `${SCRIPT}-${String(process.pid)}`;
  const remove = (): void => rmSync(work, { recursive: true, force: true });
  const undoSignals = stopChildrenOnSignal({ tag, pids: new Set(), cleanup: remove });
  const env = childEnv(work, tag);
  const cache = env['BUN_INSTALL_CACHE_DIR'];
  const held = new Set(cache === undefined ? [] : loopbackEntries(cache));
  try {
    // Every directory judged before the first is cloned: a typo in the third costs no twenty minutes.
    const sources: AppSource[] = [];
    for (const dir of dirs) {
      const source = await appSource(dir, env);
      if (typeof source === 'string') throw badFlag(`--app ${source}`);
      sources.push(source);
    }
    requireDisk(work);
    say('packing this tree');
    const tree = await packTree(root, join(work, 'release'));
    const apps: AppReport[] = [];
    for (const [index, source] of (tree.findings.length > 0 ? [] : sources).entries()) {
      const into = join(work, `app-${String(index + 1)}`);
      const done = await rehearseApp({
        app: source.dir,
        commit: source.commit,
        prepare: () => prepareApp({ root, work, env, tree }, source, into),
        say: (stage) => say(`${source.dir}: ${stage}`),
      });
      // Before the clone goes: a server a test left running still writes under it.
      await killUpgradeTree(tag, new Set());
      if (!keep) rmSync(into, { recursive: true, force: true });
      apps.push(keep ? done : { ...done, root: null });
    }
    return rehearsalResult(tree, apps, sources.length);
  } finally {
    undoSignals();
    await killUpgradeTree(tag, new Set());
    if (cache !== undefined) purgeLoopbackEntries(cache, held);
    if (!keep) await scratch.dispose();
  }
}

if (import.meta.main) {
  const argv = Bun.argv.slice(2);
  const json = argv.includes('--json');
  try {
    const args = parseScriptArgs(argv, {
      names: ['app', 'keep'],
      refuse: (unknown) =>
        badFlag(`unknown flag(s): ${unknown.map((name) => `--${name}`).join(', ')}`),
    });
    report(await rehearse(args), json);
  } catch (error) {
    if (!(error instanceof ScriptError)) throw error;
    report({ ok: false, script: SCRIPT, summary: 'refused', findings: [error.toFinding()] }, json);
  }
}
