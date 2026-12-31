// `x heavy`: the machine ledger as a command. `status` (`cmd-heavy-status.ts`) is a read that changes
// nothing; `run` puts any command inside one reservation, passes its exit code through and forwards
// stop signals, which is how a repository with no Ultimate in it shares the same queue.

import { REDACTED } from '@ultimat3/core';
import { heavySpec } from './cmd-heavy-spec';
import type { CliCommand, CommandContext } from './command';
import { MissingPositionalError } from './errors';
import { readIntFlag } from './flag-number';
import type { HeavyChild } from './heavy';
import { withHeavy } from './heavy';
import {
  HeavyCommandNotFoundError,
  HeavyNotShortError,
  HeavyWaitExpiredError,
} from './heavy-errors';
import { mainLineCommand, SHORT_LIMIT_MS, SHORT_PLACE_MB } from './heavy-short';
import { runShort } from './heavy-short-run';
import { DEFAULT_RUN_MB } from './heavy-weights';
import type { HandOffChild } from './local-cli-handoff';
import { handOff } from './local-cli-handoff';
import { msg } from './messages';
import type { CommandResult } from './output';
import { findingFrom } from './output';
import { flagBool, flagString } from './parse';
import { inOneRun, knowSecretsOf, redactedWords } from './verify-stalled-redact';

/** Read through `readIntFlag`, which refuses `5m`, `NaN` and a fraction with the flag's name. */
const MAX_WAIT_FLAG = 'max-wait';

const MAX_RUN_MB = 1024 * 1024;
const MAX_WAIT_SECONDS = 7 * 24 * 60 * 60;
/** `EX_TEMPFAIL`: never the command's own answer, because the command never ran. */
const WAIT_EXPIRED_EXIT = 75;
/** What `timeout(1)` answers for a command it stopped. */
const LIMIT_EXIT = 124;

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;

/**
 * The run as the ledger's files, the wait lines and a finding name it: a command line may hold a
 * credential, and each of them is read by others, so none is ever given it as it was typed. What the
 * command is given as one is cut from the label and the folder as well, however short it is.
 */
function shownRun(ctx: CommandContext) {
  const { json, passthrough } = ctx.args;
  const shown = (words: readonly string[]) => redactedWords(words, passthrough);
  const kept = ['cwd', 'label', 'mb', MAX_WAIT_FLAG].flatMap((name) => {
    const value = flagString(ctx.args, name);
    return value === undefined ? [] : [`--${name}`, value];
  });
  const flags = json ? [...kept, '--json'] : kept;
  const line = mainLineCommand(shown(flags), shown(passthrough));
  const whole = line === mainLineCommand(flags, passthrough);
  const label = flagString(ctx.args, 'label');
  const [cwd = ''] = shown([ctx.cwd]);
  return {
    /** To read alone: the command runs in `ctx.cwd`. */
    cwd,
    label: (label === undefined ? shown(passthrough).slice(0, 3) : shown([label])).join(' '),
    /** The command as the caller typed it, less `--short`: what its refusal tells them to run. */
    again: whole
      ? line
      : `${line}   # each ${REDACTED} is a value that is not shown: put yours there`,
  };
}

export const runHeavy = (
  ctx: CommandContext,
  limitMs: number = SHORT_LIMIT_MS,
): Promise<CommandResult> =>
  inOneRun(() => {
    // Before anything of the run is named: a label may repeat the value of an argument.
    knowSecretsOf(ctx.env, ctx.args.passthrough);
    return runKnown(ctx, limitMs);
  });

async function runKnown(ctx: CommandContext, limitMs: number): Promise<CommandResult> {
  const command = ctx.args.passthrough;
  const first = command[0];
  if (first === undefined || ctx.args.positionals.length > 0) {
    throw new MissingPositionalError({
      command: 'heavy run',
      positional: '-- command',
      example: 'x heavy run --label tests -- bun test',
    });
  }
  // Under `--json` fd 1 is this command's one document, so the child's stdout moves to fd 2.
  const stream = ctx.args.json ? undefined : ('stderr' as const);
  const envelope = { command: 'heavy', ...(stream === undefined ? {} : { stream }) };
  const path = ctx.env['PATH'];
  if (Bun.which(first, { cwd: ctx.cwd, ...(path === undefined ? {} : { PATH: path }) }) === null) {
    const [named = ''] = redactedWords([first], command);
    const finding = findingFrom(new HeavyCommandNotFoundError(named));
    return { ...envelope, ok: false, summary: finding.cause, findings: [finding], exitCode: 127 };
  }
  const mb = readIntFlag(ctx.args, {
    name: 'mb',
    command: 'heavy',
    min: 1,
    max: MAX_RUN_MB,
    example: 'x heavy run --mb 4096 -- bun test',
  });
  const maxWait = readIntFlag(ctx.args, {
    name: MAX_WAIT_FLAG,
    command: 'heavy',
    min: 0,
    max: MAX_WAIT_SECONDS,
    example: 'x heavy run --max-wait 300 -- bun test',
  });
  const short = flagBool(ctx.args, 'short');
  const { again, cwd, label } = shownRun(ctx);
  const queued = performance.now();
  let startedAt = queued;
  const request = {
    label,
    cwd,
    env: ctx.env,
    unitMb: mb ?? DEFAULT_RUN_MB,
    ...(maxWait === undefined ? {} : { maxWaitMs: maxWait * 1000 }),
    ...(short ? { short: { again, mb: mb ?? SHORT_PLACE_MB } } : {}),
  };
  const start = (child: HeavyChild): Promise<{ code: number; stopped: boolean }> => {
    startedAt = performance.now();
    const env = { ...ctx.env, ...child.env };
    // The reservation's lock goes with it: killing this wrapper frees nothing the command is still
    // using.
    const stdio: ['inherit', 'inherit' | 2, 'inherit', ...number[]] = [
      'inherit',
      ctx.args.json ? 2 : 'inherit',
      'inherit',
      ...child.fds,
    ];
    if (child.short !== undefined) {
      return runShort({ command, env, cwd: ctx.cwd, stdio, hold: child.short, limitMs });
    }
    return handOff(command, env, {
      spawn: (argv, env): HandOffChild =>
        // Untimed: the child is the command the caller asked to run, and its stop signals are
        // forwarded by `handOff`. Counted under `cli`'s spawn-timeout pin with that hand-off.
        Bun.spawn([...argv], { cwd: ctx.cwd, env, stdio }),
    }).then((code) => ({ code, stopped: false }));
  };
  const refused = (error: unknown, exitCode: number, data: { readonly started: boolean }) => {
    const finding = findingFrom(error);
    return {
      ...envelope,
      ok: false,
      summary: finding.cause,
      findings: [finding],
      exitCode,
      data: { exitCode, ...data, waitedMs: Math.round(startedAt - queued) },
    };
  };
  let ran: { readonly code: number; readonly stopped: boolean };
  try {
    ran = await withHeavy(request, start);
  } catch (error) {
    const expired = error instanceof HeavyWaitExpiredError;
    if (!expired && !(error instanceof HeavyNotShortError)) throw error;
    startedAt = performance.now();
    return refused(error, expired ? WAIT_EXPIRED_EXIT : 1, { started: false });
  }
  const { code, stopped } = ran;
  const ranMs = performance.now() - startedAt;
  const waitedMs = startedAt - queued;
  if (stopped) {
    const why = `it was still running after ${seconds(limitMs)}, so it was stopped with everything it had started`;
    const data = { started: true, ranMs: Math.round(ranMs) };
    return refused(new HeavyNotShortError({ label, why, again }), LIMIT_EXIT, data);
  }
  return {
    ...envelope,
    ok: code === 0,
    summary: msg('cli.heavy.run.done', {
      command: label,
      code,
      ran: seconds(ranMs),
      waited: seconds(waitedMs),
    }),
    exitCode: code,
    data: { exitCode: code, ranMs: Math.round(ranMs), waitedMs: Math.round(waitedMs) },
  };
}

export const heavyCommand: CliCommand = {
  spec: heavySpec,
  async run(ctx) {
    if (ctx.args.subcommand === 'run') return runHeavy(ctx);
    // Loaded by the one that prints it: `run` stays resident beside the command it holds a place for,
    // and the status reads the gate's floor, with every package the gate reads behind it.
    const { heavyStatus } = await import('./cmd-heavy-status');
    return heavyStatus(ctx);
  },
};
