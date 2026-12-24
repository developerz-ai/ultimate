// Single responsibility: a failure this package answers for, LOGGED and then reported. Core's
// `reportError` states that its caller has already logged — its default reporter is a no-op — so a
// surface that only reported left no trace at all wherever no monitor is installed, and two of
// them told the client to read a node log that held nothing.

import { failureFields, failureStreak, logger, reportError } from '@ultimat3/core';

/** Ids that find the socket, never a frame, a token or anything else the caller sent. */
type ReportIds = Readonly<Record<string, string>>;

const report = (error: unknown, operation: string, extra: ReportIds | undefined): void =>
  reportError(error, {
    source: 'realtime',
    scope: { operation, ...(extra === undefined ? {} : { extra }) },
  });

/** One failure, one `<operation> failed` line with its code, cause and fix, one report. */
export function reportFailure(error: unknown, operation: string, extra?: ReportIds): void {
  logger.error(`${operation} failed`, { ...extra, ...failureFields(error) });
  report(error, operation, extra);
}

export interface DependencyFailures {
  failed(error: unknown, extra?: ReportIds): void;
  /** The dependency answered — a refusal is an answer. Ends the outage, if there was one. */
  passed(): void;
}

/**
 * For a dependency asked once per socket or per redial (a token service, a grant refresh): while it
 * is down that is ONE fact however many callers wait on it, so the line is written when an outage
 * opens or changes its cause, and once more when it ends. Every failure is still reported.
 */
export function dependencyFailures(operation: string): DependencyFailures {
  const streak = failureStreak({
    event: `${operation} failed`,
    recoveredEvent: `${operation} recovered`,
  });
  return {
    failed(error, extra) {
      streak.failed(error, extra);
      report(error, operation, extra);
    },
    passed: () => streak.passed(),
  };
}

const perDependency = new WeakMap<object, DependencyFailures>();

/**
 * The failures of one app-supplied function, whoever calls it: an upgrade's dependencies are
 * handed over per request, so nothing longer-lived is there to hold the outage.
 */
export function failuresOf(dependency: object, operation: string): DependencyFailures {
  const known = perDependency.get(dependency);
  if (known !== undefined) return known;
  const made = dependencyFailures(operation);
  perDependency.set(dependency, made);
  return made;
}
