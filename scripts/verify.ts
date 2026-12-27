#!/usr/bin/env bun
// The gate for the framework repo itself: `x verify`, run at the repo root. The step list, the
// runner, the report and the exit code all come from @ultimat3/cli — a contributor and a user see
// the same steps because there is only one list. This file adds the two rules a package monorepo
// enforces that the CLI cannot know on its own: the tier table, and its generated manifest — each
// step's list in `verify-host-checks.ts`.
//
//   bun run scripts/verify.ts [--json] [--verbose] [--workers N] [--only <step>[,<step>…]]
//   bun run scripts/verify.ts --only unit --shard i/n [--timings file]   # one CI runner's slice
//   bun run scripts/verify.ts --only live --within 420                   # stopped by then, and named
//   bun run scripts/verify.ts merge <part.json…> [--json]                # the parts, as one verdict
//
// `--shard` and `merge` are how CI runs this gate on several runners and still gets ONE verdict: each
// part is `--only` (and `--shard` for the parallel suites), and `merge` is red for a step no part ran.
// `x verify` has both, but refuses the repo root (`X_NOT_IN_APP`) and carries no host checks, so
// they are spelled here too — same readers, same merge, this file's `HOST_CHECKS` under them.
//
// `--within` is what is left of the part's job, in seconds. A step that hangs, or runs on a slow
// machine, is stopped inside it and named with its test file and the pace; a job GitHub cancels names
// neither.
//
// `--workers` is the CLI's own flag, passed through: the test steps shard over `cpus` by default,
// and on a shared machine that width was measured to take the whole gate down (OOM-killed twice
// on 2026-09-07 beside two other suites). It narrows the WIDTH of the run, never the gate.

import { exec, exitCodeFor, render, runVerify, VERIFY_STEPS } from '@ultimat3/cli';
import { isUltimateError } from '@ultimat3/core';
import { requireBunVersion } from '../packages/cli/src/app-root';
import { BadFlagError, MissingPositionalError } from '../packages/cli/src/errors';
import { readVerifyFloor } from '../packages/cli/src/verify-floor';
import { gateMemoryPlan, watchGatePeak } from '../packages/cli/src/verify-memory';
import { mergeParts, parsePart, VerifyMergeInputError } from '../packages/cli/src/verify-merge';
import { measurePace } from '../packages/cli/src/verify-pace';
import { withVerifyProgress } from '../packages/cli/src/verify-progress';
import { jsonRows } from '../packages/cli/src/verify-services-stack';
import { readTimings } from '../packages/cli/src/verify-shard';
import { VERIFY_STEP_NAMES } from '../packages/cli/src/verify-step';
import { writeErrorLine } from '../packages/cli/src/write-line';
import { TEST_PROOF_ENV } from '../packages/testing/src/test-proof';
import { flagBool, parseScriptArgs } from './lib/args';
// why: one-line import so guards-doc attributes the rule's code to this guard (single-source rule).
import {
  COMPOSE_FILE,
  GATE_SERVICES_ENV,
  GATE_SERVICES_OVERRIDE,
  gateServicesProject,
  loopbackListeners,
  publishedPorts,
  readGateServices,
} from './lib/gate-services-env';
import type { Finding } from './lib/log';
import { report, writeOut } from './lib/log';
import { repoRoot } from './lib/run';
import {
  REPO_GATE,
  readVerifyArgs,
  refuseRunFlags,
  VERIFY_KNOWN,
  VERIFY_SUBCOMMANDS,
} from './lib/verify-args';
import { REMOTE_PROJECT } from './remote-verify';
import { HOST_CHECKS } from './verify-host-checks';

// why: the names and fix this guard reports; the rules are the host-side gate-services contract.
const GATE_SERVICES_CODE = 'X_GATE_SERVICES_UNAVAILABLE';
const GATE_SERVICES_FIX = 'bun run setup';

/**
 * Validate a busy-box setup's generated port override before the gate uses it. On an idle box no
 * env file exists and this is a strict no-op. When setup did generate the pair, refuse a missing
 * override or a shifted host port that another process now holds. This READS nothing but the two
 * generated files and the local bind table: it never starts, stops or recreates a compose project,
 * so the other run's containers, ports and data are left alone.
 */
export function gateServicesFindings(
  env: string,
  overrideSource: string,
  occupiedPorts: ReadonlySet<number>,
): readonly Finding[] {
  if (env === '' && overrideSource === '') return [];
  if (env === '') {
    return [
      {
        code: GATE_SERVICES_CODE,
        cause: `${GATE_SERVICES_OVERRIDE} exists but ${GATE_SERVICES_ENV} is missing`,
        fix: GATE_SERVICES_FIX,
      },
    ];
  }
  if (overrideSource === '') {
    return [
      {
        code: GATE_SERVICES_CODE,
        cause: `${GATE_SERVICES_ENV} exists but ${GATE_SERVICES_OVERRIDE} is missing; compose publishes fixed ports instead of the shifted URLs. Run the compose command printed by setup.`,
        fix: GATE_SERVICES_FIX,
      },
    ];
  }
  const portLists = [...overrideSource.matchAll(/^[ \t]+ports[ \t]*:[ \t]*([^\n]*)/gm)];
  if (
    portLists.length === 0 ||
    portLists.some((match) => !/^!override(?:\s|$)/.test(match[1] ?? ''))
  ) {
    return [
      {
        code: GATE_SERVICES_CODE,
        cause: `${GATE_SERVICES_OVERRIDE} does not carry !override port replacements, so compose would keep the fixed host ports`,
        fix: GATE_SERVICES_FIX,
      },
    ];
  }
  const clashes = [...overrideSource.matchAll(/:\s*(\d{4,5}):\d{2,5}\b/g)]
    .map((match) => Number.parseInt(match[1] ?? '', 10))
    .filter(
      (port) => Number.isInteger(port) && port > 0 && port <= 65535 && occupiedPorts.has(port),
    );
  if (clashes.length > 0) {
    return [
      {
        code: GATE_SERVICES_CODE,
        cause: `shifted port(s) ${[...new Set(clashes)].join(', ')} in ${GATE_SERVICES_OVERRIDE} are held by another project; a second up would recreate its containers or fail on its ports`,
        fix: GATE_SERVICES_FIX,
      },
    ];
  }
  return [];
}

// The host checks live in `verify-host-checks.ts`; every name this file exported still resolves here.
export {
  BOUNDARY_CHECKS,
  ERROR_CHECKS,
  ERROR_REFERENCE,
  errorCodeDocs,
  errorContract,
  frameworkFiles,
  frameworkManifest,
  HOST_CHECKS,
  MANIFEST_CHECKS,
  manifestFailureCause,
  tierBoundaries,
} from './verify-host-checks';

async function gateServicesCheck(
  root: string,
  pair: { readonly env: string; readonly override: string },
  remote: boolean,
): Promise<readonly Finding[]> {
  const defaults = pair.env === '' && pair.override === '';
  const occupied = new Set(await loopbackListeners());
  try {
    const project = defaults ? undefined : remote ? REMOTE_PROJECT : gateServicesProject(root);
    const result = await exec(
      [
        'docker',
        'compose',
        ...(project === undefined ? [] : ['-p', project]),
        '-f',
        COMPOSE_FILE,
        ...(defaults
          ? []
          : ['-f', remote ? 'docker/.remote-gate.override.yml' : GATE_SERVICES_OVERRIDE]),
        'ps',
        '--format',
        'json',
      ],
      { cwd: root },
    );
    if (result.ok) {
      for (const row of jsonRows(result.stdout)) {
        const id = row['ID'];
        if (typeof id !== 'string' || id === '') continue;
        const inspection = await exec(['docker', 'inspect', id], { cwd: root });
        const container = inspection.ok ? jsonRows(inspection.stdout)[0] : undefined;
        const config = container?.['Config'];
        const labels =
          typeof config === 'object' && config !== null && 'Labels' in config
            ? config.Labels
            : undefined;
        const workingDir =
          typeof labels === 'object' &&
          labels !== null &&
          'com.docker.compose.project.working_dir' in labels
            ? labels['com.docker.compose.project.working_dir']
            : undefined;
        if (
          (project !== undefined && row['Project'] !== project) ||
          workingDir !== `${root}/docker` ||
          row['State'] !== 'running' ||
          row['Health'] !== 'healthy'
        )
          continue;
        const publishers = row['Publishers'];
        if (!Array.isArray(publishers)) continue;
        for (const publisher of publishers) {
          if (
            typeof publisher === 'object' &&
            publisher !== null &&
            'PublishedPort' in publisher &&
            typeof publisher.PublishedPort === 'number'
          )
            occupied.delete(publisher.PublishedPort);
        }
      }
    }
  } catch {
    // Cannot establish ownership, so occupied ports remain conflicts.
  }
  if (defaults) {
    const ports = publishedPorts(await Bun.file(`${root}/${COMPOSE_FILE}`).text());
    const clashes = ports.filter((port) => occupied.has(port));
    return clashes.length === 0
      ? []
      : [
          {
            code: GATE_SERVICES_CODE,
            cause: `Fixed test service ports ${clashes.join(', ')} are occupied. Run setup and the compose command it prints.`,
            fix: GATE_SERVICES_FIX,
          },
        ];
  }
  return gateServicesFindings(pair.env, pair.override, occupied);
}

/**
 * `merge <part.json…>`: the parts CI ran on separate runners, folded by the CLI's own `mergeParts`
 * under this repo's `x.verify.json`. Green only when every step of the gate is in exactly one part
 * (or in every shard of one split) — a step no part ran is `X_VERIFY_MERGE_INCOMPLETE`.
 */
export async function mergeGateParts(root: string, files: readonly string[]) {
  if (files.length === 0) {
    throw new MissingPositionalError({
      command: 'verify merge',
      positional: 'part.json…',
      example: 'bun run verify merge parts/*.json --json',
    });
  }
  const parts = await Promise.all(
    files.map(async (file) => {
      const handle = Bun.file(file);
      // An unmatched `parts/*.json` arrives as that literal: refused by name, never an ENOENT.
      if (!(await handle.exists())) {
        throw new VerifyMergeInputError({ file, reason: 'does not exist', command: REPO_GATE });
      }
      return parsePart(file, await handle.text(), REPO_GATE);
    }),
  );
  // No coverage riders: this root is not an app. The framework's floor is judged per package and
  // for `scripts/`, one process each, by `scripts/coverage-gate.ts` — the `packages` CI job.
  return mergeParts(parts, await readVerifyFloor(root), VERIFY_STEP_NAMES, { command: REPO_GATE });
}

if (import.meta.main) {
  // This repository is red today where an app is only told until the next major (`test-proof.ts`).
  Bun.env[TEST_PROOF_ENV] ??= 'strict';
  const args = parseScriptArgs(Bun.argv.slice(2), VERIFY_KNOWN);
  const root = repoRoot();
  const verbose = flagBool(args, 'verbose');
  try {
    // The runtime first, as `x` itself does (`dispatch`): this script calls `runVerify` directly
    // and so skipped that check. A gate on a Bun below the pin is not the gate CI runs — on Bun
    // 1.4.0 (oven-sh/bun#40578, fixed in 1.4.1) every browser barrel bundles to an empty
    // `export { … }` and `scripts/browser-barrel.test.ts` goes red over code nobody changed, after
    // the whole gate has run. One coded line, before any step, names the cause instead.
    requireBunVersion(Bun.version);
    const [word, ...rest] = args.positionals;
    if (word !== undefined && !(VERIFY_SUBCOMMANDS as readonly string[]).includes(word)) {
      // A stray word used to be dropped and the whole gate ran: `verify lint` is not `--only lint`.
      throw new BadFlagError({
        flag: 'only',
        command: 'verify',
        reason: `"${word}" is not a subcommand (${VERIFY_SUBCOMMANDS.join(', ')}); a step is named with --only`,
        fix: 'bun run verify --only lint',
      });
    }
    if (word === 'merge') refuseRunFlags(args);
    const gate = readVerifyArgs(args);
    // A busy-box setup writes an override and shifted env; judge them before any step runs, so a
    // stale pair is a coded refusal and not a gate that silently targets the other run's services.
    const needsServices =
      word !== 'merge' &&
      (gate.only === undefined ||
        gate.only.some((step) =>
          ['unit', 'contract', 'live', 'job', 'exercise', 'e2e'].includes(step),
        ));
    let pair = needsServices ? await readGateServices(root) : { env: '', override: '' };
    let remote = false;
    if (needsServices && pair.env === '' && pair.override === '') {
      const remoteEnv = Bun.file(`${root}/docker/.remote-gate.env`);
      const remoteOverride = Bun.file(`${root}/docker/.remote-gate.override.yml`);
      if (await remoteEnv.exists()) {
        const env = await remoteEnv.text();
        const entries = [...env.matchAll(/^(TEST_[A-Z0-9_]+)=(.*)$/gm)];
        if (entries.length > 0 && entries.every((entry) => Bun.env[entry[1] ?? ''] === entry[2])) {
          pair = {
            env,
            override: (await remoteOverride.exists()) ? await remoteOverride.text() : '',
          };
          remote = true;
        }
      }
    }
    const gateServices = needsServices ? await gateServicesCheck(root, pair, remote) : [];
    if (gateServices.length > 0) {
      report(
        {
          ok: false,
          script: 'verify',
          summary: 'gate services cannot be started safely on this box',
          findings: gateServices,
        },
        args.json,
      );
      process.exit(1);
    }
    const serviceEnv = Object.fromEntries(
      [...pair.env.matchAll(/^(TEST_[A-Z0-9_]+)=(.*)$/gm)].map((match) => [match[1], match[2]]),
    );
    const result =
      word === 'merge'
        ? await mergeGateParts(root, rest)
        : // Progress on stderr in either render — a line per finished step, a heartbeat while one
          // runs — so a cancelled CI part's log ends where it hung (#589) and a harness that
          // kills on silence never kills a healthy gate. stdout stays the one document.
          await withVerifyProgress(
            writeErrorLine,
            async (progress) =>
              runVerify(VERIFY_STEPS, {
                root,
                runner: exec,
                env: { ...Bun.env, ...serviceEnv },
                hostChecks: HOST_CHECKS,
                command: REPO_GATE,
                // The deadlines at this machine's pace: a 2-core fleet box is not a 4-core CI runner.
                pace: measurePace(),
                ...(gate.only === undefined ? {} : { only: gate.only }),
                ...(gate.workers === undefined ? {} : { workers: gate.workers }),
                ...(gate.withinMs === undefined ? {} : { withinMs: gate.withinMs }),
                ...progress,
                ...(gate.shard === undefined
                  ? {}
                  : {
                      shard: {
                        ...gate.shard,
                        ...(gate.timings === undefined
                          ? {}
                          : { timings: await readTimings(gate.timings, REPO_GATE) }),
                      },
                    }),
              }),
            {
              render: args.json ? 'json' : 'human',
              repoGate: REPO_GATE,
              memory: {
                plan: () =>
                  gateMemoryPlan({
                    root,
                    env: Bun.env,
                    ...(gate.only === undefined ? {} : { only: gate.only }),
                    ...(gate.workers === undefined ? {} : { workers: gate.workers }),
                  }),
                watch: (phases) => watchGatePeak(phases),
              },
            },
          );
    // Through `writeOut`, not `process.stdout.write`: see the note there. A failing gate's JSON
    // carries each failed step's own output, which is exactly when the payload clears 64KB and
    // exactly when a developer needs it — so the truncation only ever bit the runs that mattered.
    writeOut(`${render(result, args.json, verbose)}\n`);
    process.exit(exitCodeFor(result));
  } catch (error) {
    // A refused flag, a refused shard and an unreadable part are all coded: reported in the
    // script's own shape, never as a stack trace.
    if (!isUltimateError(error)) throw error;
    const finding = { code: error.code, cause: error.cause, fix: error.fix };
    report({ ok: false, script: 'verify', summary: 'refused', findings: [finding] }, args.json);
  }
}
