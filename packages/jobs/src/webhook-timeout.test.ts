// A webhook that declares no `timeout`: the receiver decides how long it holds a worker's slot, and
// eight silent ones hold a worker. 33.x says so at the first delivery; both documented examples set one.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path'; // why: Bun ships no path API.
import { installLogSink } from '@ultimat3/core';
import { resetJobs } from './job';
import { harness, resetHarness } from './webhook-harness-fixture';

const previous = process.env['ULTIMATE_ENV'];

beforeEach(() => {
  resetJobs();
  resetHarness();
});
afterEach(() => {
  if (previous === undefined) delete process.env['ULTIMATE_ENV'];
  else process.env['ULTIMATE_ENV'] = previous;
});

/** The `webhook.no_timeout` lines two deliveries of one webhook leave behind, in `environment`. */
async function said(
  environment: string,
  over: Parameters<typeof harness>[0] = {},
): Promise<readonly Record<string, unknown>[]> {
  process.env['ULTIMATE_ENV'] = environment;
  const lines: string[] = [];
  const release = installLogSink((line) => lines.push(line));
  try {
    const one = harness({ ...over, env: { ULTIMATE_ENV: 'test' } });
    expect(lines.filter((line) => line.includes('webhook.no_timeout'))).toEqual([]);
    await one.run();
    await one.run();
  } finally {
    release();
  }
  return lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line['msg'] === 'webhook.no_timeout');
}

describe('a webhook with no timeout', () => {
  for (const environment of ['development', 'staging', 'production']) {
    test(`is said once, at its first delivery, in ${environment}`, async () => {
      expect(await said(environment)).toEqual([
        expect.objectContaining({
          level: 'warn',
          webhook: 'partner-hooks-1',
          cause: expect.stringContaining('worker'),
          fix: expect.stringMatching(/^timeout: '10s',/),
        }),
      ]);
    });
  }

  test('is not said in a test, and never of one that declares a timeout', async () => {
    expect(await said('test')).toEqual([]);
    resetJobs();
    expect(await said('production', { timeout: '10s' })).toEqual([]);
  });
});

test('both documented webhook() declarations set a timeout', async () => {
  const root = join(import.meta.dir, '../../..');
  for (const page of ['packages/jobs/README.md', 'wiki/Jobs-And-Workflows.md']) {
    const text = await Bun.file(join(root, page)).text();
    const declared = text.split('= webhook({').slice(1);
    expect([page, declared.length]).toEqual([page, 1]);
    for (const one of declared)
      expect(one.slice(0, one.indexOf('\n});'))).toContain("timeout: '10s'");
  }
});
