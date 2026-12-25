// The `live` step's one precondition: a test database. When the floor requires the step (or
// `--only` asks for it) and nothing answers, the gate starts the stack `x new` wrote
// (`verify-services.ts`) and hands its env to the suites — so "no database" is one command the
// gate runs itself, not a runner each app writes.

import { runnableHere } from './cli-runner';
import type { Runner } from './exec';
import { msg } from './messages';
import { floorRequires, readVerifyFloor } from './verify-floor';
import type { LoginProbe, Probe, StackReport } from './verify-services';
import {
  ensureTestServices,
  SERVICES_DOWN,
  SERVICES_UP,
  TEST_DATABASE_KEY,
} from './verify-services';
import type { StepOutcome, VerifyContext, VerifyStep } from './verify-step';
import { writeErrorLine } from './write-line';

/**
 * Whether this run needs `live`: `floored` when the committed floor holds it (an empty suite is
 * red there), `asked` when only `--only` named it.
 */
async function liveRequired(ctx: VerifyContext): Promise<'floored' | 'asked' | undefined> {
  if (floorRequires(await readVerifyFloor(ctx.root), 'live')) return 'floored';
  const only = ctx.only === undefined ? [] : typeof ctx.only === 'string' ? [ctx.only] : ctx.only;
  return only.includes('live') ? 'asked' : undefined;
}

/** `ctx` whose every child sees `env` beneath its own overrides — an explicit unset still wins. */
function withEnv(ctx: VerifyContext, env: Readonly<Record<string, string>>): VerifyContext {
  const runner: Runner = (command, options) =>
    ctx.runner(command, { ...options, env: { ...env, ...options.env } });
  return { ...ctx, runner, env: { ...(ctx.env ?? Bun.env), ...env } };
}

/** The database answered, so a `live` test that skipped did so with one in reach. */
const reached = (outcome: StepOutcome): StepOutcome => ({ ...outcome, services: 'reached' });

const withWarning = (outcome: StepOutcome, warning: string): StepOutcome => ({
  ...outcome,
  warnings: [...(outcome.warnings ?? []), warning],
});

/** The one line about the stack: which it is, and what became of it. Stderr: stdout may be JSON. */
const stackLine = (stack: StackReport, services: readonly string[]): string =>
  msg(`cli.verify.services.line.${stack.state}`, {
    project: stack.project,
    services: services.join(', '),
    other: stack.with ?? '',
    why: stack.why === undefined ? '' : msg(`cli.verify.services.why.${stack.why}`),
    stop: runnableHere('x clean --services'),
  });

/**
 * `step` with its database found or started first. A stack that cannot be started is the step's
 * FINDING when the floor holds `live` and nothing ran — the services are why, and the floor's own
 * `X_VERIFY_SUITE_VANISHED` would only restate the symptom with a fix that reruns it. Otherwise it
 * stays a WARNING carrying `X_TEST_SERVICES_UNAVAILABLE`: tests that ran without it still count.
 * Never torn down: the next run reuses it, and the warning says how to stop it.
 */
export function withTestServices(
  step: VerifyStep,
  probe?: Probe,
  login?: LoginProbe,
  say: (line: string) => void = writeErrorLine,
): VerifyStep {
  return {
    ...step,
    async run(ctx) {
      const required = await liveRequired(ctx);
      if (required === undefined) return step.run(ctx);
      const verdict = await ensureTestServices({
        root: ctx.root,
        runner: ctx.runner,
        env: ctx.env ?? Bun.env,
        ...(probe === undefined ? {} : { probe }),
        ...(login === undefined ? {} : { login }),
      });
      if (verdict.kind === 'ambient') {
        // The caller's own URL is a database in reach; no stack and no URL is none.
        const own = (ctx.env ?? Bun.env)[TEST_DATABASE_KEY];
        const outcome = await step.run(ctx);
        return own === undefined || own === '' ? outcome : reached(outcome);
      }
      if (verdict.kind === 'unavailable') {
        const outcome = await step.run(ctx);
        const ranNothing = outcome.tests?.ran === 0 && outcome.shard === undefined;
        if (required === 'floored' && ranNothing) {
          const findings = [verdict.finding, ...outcome.findings];
          return { ...outcome, ok: false, findings, services: 'unavailable' };
        }
        const { code, cause, fix } = verdict.finding;
        return {
          ...withWarning(outcome, msg('cli.verify.services.unavailable', { code, cause, fix })),
          services: 'unavailable',
        };
      }
      if (verdict.stack !== undefined) say(stackLine(verdict.stack, verdict.startedServices));
      const outcome = reached(await step.run(withEnv(ctx, verdict.env)));
      // Whatever this run's `up` started, by compose's answer — a reachable Postgres beside a
      // freshly started Redis still leaves containers running; a stack already up says nothing.
      // Nor does one the `started` line named, with its stop command: a first green run ended on
      // "with 1 warning(s)" over containers it had already spoken of, and no warning to act on.
      // The lines of a reused and a shared stack name neither, so what was added to one is said.
      const told = verdict.stack?.state === 'started';
      if (told || verdict.startedServices.length === 0) return outcome;
      return withWarning(
        outcome,
        msg('cli.verify.services.started', {
          services: verdict.startedServices.join(', '),
          command: SERVICES_UP.join(' '),
          stop: SERVICES_DOWN,
        }),
      );
    },
  };
}
