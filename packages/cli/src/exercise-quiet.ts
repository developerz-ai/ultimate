// The log lines the exercise pass provokes itself, folded into one. The crash proof kills simulated
// workers at every step boundary, and each says `X_DB_UNAVAILABLE: cannot reach the database` as a real
// one would: a red step beside hundreds of them read as "the database is down".

import type { LogSink } from '@ultimat3/core';
import { currentLogStream, installLogSink, logger } from '@ultimat3/core';
import { isSimFaultLine } from '@ultimat3/testing';

/** The levels that ask for every line, the simulated ones included. */
const EVERY_LINE: ReadonlySet<string> = new Set(['debug', 'trace']);

/** Core's own lanes: `error` and above to stderr, the rest where `setLogStream` points. */
const toStreams: LogSink = (line, level) => {
  const stderr = level === 'error' || level === 'fatal' || currentLogStream() === 'stderr';
  (stderr ? process.stderr : process.stdout).write(`${line}\n`);
};

/**
 * `work`, with each line quoting a simulated fault counted instead of written, and the count said once
 * at the end. Every other line — a real `X_DB_UNAVAILABLE` too — is written as it comes.
 */
export async function withSimulatedCrashesFolded<T>(
  env: Readonly<Record<string, string | undefined>>,
  work: () => Promise<T>,
  write: LogSink = toStreams,
): Promise<T> {
  if (EVERY_LINE.has(env['LOG_LEVEL'] ?? '')) return work();
  let folded = 0;
  const release = installLogSink((line, level) => {
    if (isSimFaultLine(line)) folded += 1;
    else write(line, level);
  });
  try {
    return await work();
  } finally {
    if (folded > 0) {
      logger.info('exercise.simulated-crashes', {
        folded,
        note: 'lines of workers the crash proof killed on purpose, not of your database; LOG_LEVEL=debug prints each',
      });
    }
    release();
  }
}
