// Single responsibility: how a container's boot failure is said — ONE `fatal` line through the
// logger, in place of Bun's own dump of the uncaught throw, which is some 25 plain lines with no
// `level`, `role` or `ts` that no log query finds. The throw itself still belongs to the caller.

import { failureFields, failureStack, logger } from '@ultimat3/core';

export interface BootFailure {
  /** The role as it was asked for, readable or not: a bad `ROLE` is one of the failures. */
  readonly role: string;
  /** A supervised child already wrote its own line (`ChildLink.refused`). */
  readonly said: boolean;
}

/**
 * Say it, and keep Bun from saying it again. Answers `error` for the caller to rethrow: an entry
 * that catches `runRole` keeps the refusal, and one that does not — `apps/<app>/server.ts` — exits
 * 1 with the line and nothing else.
 *
 * The listener lives for the rest of this turn only. An unhandled rejection is raised before any
 * timer runs, so by the next turn the error was either caught or has ended the process, and a
 * listener left behind would swallow the app's next uncaught throw.
 */
export function bootFailed(error: unknown, failure: BootFailure): unknown {
  if (!failure.said) {
    const stack = failureStack(error);
    logger.fatal('ultimate boot failed', {
      role: failure.role,
      ...failureFields(error),
      ...(stack === undefined ? {} : { stack }),
    });
  }
  const leave = (thrown: unknown): void => {
    // Another throw of the same turn is not this boot's: printed as Bun would have.
    if (thrown !== error) console.error(thrown);
    process.exit(1);
  };
  process.on('uncaughtException', leave);
  setTimeout(() => process.off('uncaughtException', leave), 0);
  return error;
}
