// The queue `x g job` writes into a generated job: one the app's worker serves. `jobs.queues` in
// `app.config.ts` is that set; a job naming no queue lands on `default`, which a Deployment pinning
// `WORKER_QUEUES` to the declared queues never claims — enqueued, acknowledged, never run.

/**
 * `undefined` (no `queue:` written, so `default`) when the app serves `default` — the config's own
 * default — or declares nothing; otherwise the first queue the app declared.
 */
export function servedJobQueue(configured: readonly string[] | undefined): string | undefined {
  if (configured === undefined || configured.length === 0) return undefined;
  return configured.includes('default') ? undefined : configured[0];
}

/**
 * A queue name as a single-quoted TS string literal, whatever characters it holds: JSON's escapes
 * (a backslash, every control character — a newline left raw is an unterminated literal), then
 * the quotes swapped, since a double quote needs none inside single ones.
 */
export const queueLiteral = (queue: string): string =>
  `'${JSON.stringify(queue).slice(1, -1).replaceAll('\\"', '"').replaceAll("'", "\\'")}'`;

/** The job's `queue:` line, or nothing for the job's own default. */
export const queueLine = (queue: string | undefined): string =>
  queue === undefined
    ? ''
    : `  // A queue this app's worker serves (\`jobs.queues\`, app.config.ts): no worker claims \`default\`.\n  queue: ${queueLiteral(queue)},\n`;
