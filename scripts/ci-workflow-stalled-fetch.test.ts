// A fetch of GitHub that has gone silent ends, so that `actions/checkout` can ask again. git waits for
// ever by default. Over 220 runs of ci.yml (2026-12-22 to 29) 21 of 7,565 checkouts took 81 to 449 s,
// where every other one on Linux took 14 s at most: one run in ten had such a job.

import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { readWorkflow, type Workflow } from './lib/ci-workflow-read';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './lib/run';

setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

/** Scorecard publishes nothing from a workflow that has an `env:` of its own, so it goes without. */
const WITHOUT = 'scorecard.yml';

const names = [
  ...new Bun.Glob('*.yml').scanSync({ cwd: `${repoRoot()}/.github/workflows`, dot: true }),
].sort();
const workflows = await Promise.all(
  names.map(async (name) => ({ name, workflow: await readWorkflow(name) })),
);
const checksOut = (workflow: Workflow): boolean =>
  Object.values(workflow.jobs ?? {}).some((job) =>
    (job.steps ?? []).some((step) => step.uses?.startsWith('actions/checkout@')),
  );
const limits = (workflow: Workflow) => ({
  bytesPerSecond: workflow.env?.['GIT_HTTP_LOW_SPEED_LIMIT'],
  seconds: workflow.env?.['GIT_HTTP_LOW_SPEED_TIME'],
});
const ci = limits(await readWorkflow('ci.yml'));

describe('unit · workflows · a fetch that went silent ends', () => {
  test('every workflow that checks out holds git to the same limit', () => {
    const readers = workflows.filter(
      ({ name, workflow }) => name !== WITHOUT && checksOut(workflow),
    );

    expect(readers.length).toBeGreaterThan(10);
    expect(ci.seconds).toBeDefined();
    expect(
      readers
        .filter(({ workflow }) => !Bun.deepEquals(limits(workflow), ci))
        .map(({ name }) => name),
    ).toEqual([]);
  });

  test('scorecard publishes its result, which GitHub refuses from a workflow with an env', () => {
    const workflow = workflows.find(({ name }) => name === WITHOUT)?.workflow;

    expect(workflow?.env).toBeUndefined();
    expect(JSON.stringify(workflow?.jobs)).toContain('"publish_results":true');
  });

  test('git gives up on a server that took the request and says nothing', async () => {
    const server = Bun.serve({
      port: 0,
      idleTimeout: 0,
      fetch: () => new Promise(() => undefined),
    });
    const child = Bun.spawn(['git', 'ls-remote', `http://127.0.0.1:${String(server.port)}/x.git`], {
      env: {
        PATH: process.env['PATH'],
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_HTTP_LOW_SPEED_LIMIT: ci.bytesPerSecond,
        // What is held here is that git obeys the two names; ci.yml's seconds would be waited for.
        GIT_HTTP_LOW_SPEED_TIME: '1',
      },
      stderr: 'pipe',
      stdout: 'ignore',
    });
    // The server goes at the deadline, and with it a git that would have waited for it.
    // real-clock: git is another process, and cleared as soon as it has answered
    const deadline = setTimeout(() => void server.stop(true), 15_000);
    const said = await new Response(child.stderr).text();
    clearTimeout(deadline);
    await server.stop(true);

    expect(said).toContain('too slow');
    expect(await child.exited).toBe(128);
  });
});
