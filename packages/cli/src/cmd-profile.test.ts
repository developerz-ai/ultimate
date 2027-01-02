// `x profile` against the real boot: the fixture app's own page rendered in this process under
// JavaScriptCore's sampling profiler, and a CPU-bound handler whose hottest function is known.

import { describe, expect, test } from 'bun:test';
import { REQUIRED_BUN } from './app-root';
import { bootDevFixture } from './cmd-dev-boot-fixture';
import type { ProfileTarget } from './cmd-profile';
import { profileCommandOver, profileRoute } from './cmd-profile';
import type { CommandContext } from './command';
import { exec } from './exec';
import { parseArgs } from './parse';
import { SPECS } from './registry';

const dev = bootDevFixture('.dev-profile-fixture');

const ctxFor = (argv: readonly string[]): CommandContext => ({
  args: parseArgs(argv, SPECS),
  cwd: dev.root,
  runner: exec,
  env: {},
  bunVersion: REQUIRED_BUN,
});

let stopped = 0;
const fixtureTarget = async (): Promise<ProfileTarget> => ({
  fetch: (request) => dev.fetchDev(new URL(request.url).pathname + new URL(request.url).search),
  stop: async () => {
    stopped += 1;
  },
});

function spin(n: number): number {
  return n < 2 ? n : spin(n - 1) + spin(n - 2);
}

/** 250 on a free machine, 15 on one with six times the work it has processors for. */
const ENOUGH_SAMPLES = 10;
/** Half a second each on a loaded machine, so the count is read before the test runs out of time. */
const ATTEMPTS = 8;

describe('unit · x profile <route>', () => {
  test('the hottest function of a CPU-bound render is named, with its file and line', async () => {
    const sample = () =>
      profileRoute({
        // Large enough to dominate the profile once the JIT has warmed it: a warmed spin(24) ran in
        // ~13 ms under `--rerun-each 5`, and the promise machinery around it out-sampled it.
        fetch: async () => new Response(String(spin(29))),
        path: '/',
        runs: 10,
        top: 5,
        root: import.meta.dir,
      });
    // The sampler is a thread of its own. Where the machine gives it no turn it takes one or two samples
    // of the whole run, and the hottest function of two is chance: asked again until there are enough.
    let profile = await sample();
    for (let asked = 1; asked < ATTEMPTS && profile.summary.samples < ENOUGH_SAMPLES; asked += 1) {
      profile = await sample();
    }
    expect(profile.summary.samples).toBeGreaterThanOrEqual(ENOUGH_SAMPLES);
    expect(profile.status).toBe(200);
    const source = await Bun.file(import.meta.path).text();
    const [hottest] = profile.summary.hottest;
    expect(hottest?.name).toBe('spin');
    expect(hottest?.file).toBe('cmd-profile.test.ts');
    // A line of `spin`, not of its caller. Its share is worked out in `cmd-profile-frames.test.ts`:
    // here it depends on what else this process has to do.
    const first = source.split('\n').indexOf('function spin(n: number): number {') + 1;
    expect([first, first + 1]).toContain(hottest?.line ?? 0);
  });

  test("the fixture app's page is booted, rendered, profiled and reported in --json", async () => {
    stopped = 0;
    const result = await profileCommandOver(fixtureTarget).run(
      ctxFor(['profile', '/pricing', '--runs', '5', '--top', '3', '--json']),
    );
    expect(result.ok).toBe(true);
    const data = result.data as { route: string; status: number; runs: number; hottest: unknown[] };
    expect([data.route, data.status, data.runs]).toEqual(['/pricing', 200, 5]);
    expect(data.hottest.length).toBeLessThanOrEqual(3);
    expect(stopped).toBe(1);
  });

  test('a route that answers an error is profiled and reported red, the boot still stopped', async () => {
    stopped = 0;
    const result = await profileCommandOver(fixtureTarget).run(
      ctxFor(['profile', '/no-such-page']),
    );
    expect(result.ok).toBe(false);
    expect((result.data as { status: number }).status).toBe(404);
    expect(result.findings?.[0]?.code).toBe('X_PROFILE_ROUTE_FAILED');
    expect(stopped).toBe(1);
  });

  test('no route, an absolute URL or a bad --runs is refused before anything boots', async () => {
    stopped = 0;
    const command = profileCommandOver(fixtureTarget);
    for (const argv of [
      ['profile'],
      ['profile', 'https://example.test/'],
      ['profile', '/', '--runs', '0'],
    ]) {
      await expect(command.run(ctxFor(argv))).rejects.toBeUltimateError('X_CLI_BAD_FLAG');
    }
    expect(stopped).toBe(0);
  });
});
