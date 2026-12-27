// `.github/actions/bun`: Bun's download asked for again. GitHub refused one with 403 (run
// 51832559730), `setup-bun` asks again for none, and one refused job is a red run. Held here: every
// try installs the same thing, each runs only after a refused one, later each time, and the last is
// the step's own verdict: nothing follows that could turn a third refusal green.

import { describe, expect, test } from 'bun:test';
import { repoRoot } from './lib/run';

interface Step {
  readonly id?: string;
  readonly if?: string;
  readonly uses?: string;
  readonly run?: string;
  readonly with?: Readonly<Record<string, unknown>>;
  readonly 'continue-on-error'?: boolean;
}

const stepsOf = async (name: string): Promise<readonly Step[]> => {
  const action = Bun.file(`${repoRoot()}/.github/actions/${name}/action.yml`);
  return (Bun.YAML.parse(await action.text()) as { runs: { steps: readonly Step[] } }).runs.steps;
};

describe('unit · Bun is asked for again when its download is refused', () => {
  // was: "one pin and one version, and the second only after a refused first"
  test('one pin and one version, and each try only after a refused one', async () => {
    const steps = await stepsOf('bun');
    const tries = steps.filter((step) => step.uses !== undefined);
    expect(tries).toHaveLength(3);
    const [first] = tries;
    expect(first?.uses).toMatch(/^oven-sh\/setup-bun@[0-9a-f]{40}$/);
    expect(first?.if).toBeUndefined();
    for (const [at, one] of tries.entries()) {
      expect([one.uses, one.with]).toEqual([first?.uses, first?.with]);
      // The last one's refusal is the job's.
      expect(one['continue-on-error']).toBe(at === tries.length - 1 ? undefined : true);
    }
    // Each wait and the try after it stand under the refusal of the try before, and nothing else.
    const refused = (at: number) => `steps.${tries[at]?.id ?? 'no id'}.outcome == 'failure'`;
    expect(steps.map((step) => step.if)).toEqual([
      undefined,
      refused(0),
      refused(0),
      refused(1),
      refused(1),
    ]);
  });

  // Five seconds after a refusal came the same one. And all the jobs of a run are refused at once:
  // asked for again in the same second, they are the burst that was refused.
  test('it waits half a minute, then a minute and a half, and no two jobs the same time', async () => {
    const waits = (await stepsOf('bun')).filter((step) => step.run !== undefined);
    const spans = waits.map((step) => {
      const [, from, to] = /Get-Random -Minimum (\d+) -Maximum (\d+)/.exec(step.run ?? '') ?? [];
      expect(step.run).toContain('Start-Sleep -Seconds $wait');
      expect(step.run).toContain('::notice::');
      return [Number(from), Number(to)] as const;
    });
    expect(spans.map(([from]) => from)).toEqual([30, 90]);
    for (const [from, to] of spans) expect(to - from).toBeGreaterThanOrEqual(15);
  });

  test('every setup starts with it, and downloads Bun by no other way', async () => {
    const setup = await stepsOf('setup');
    expect(setup.filter((step) => step.uses?.startsWith('oven-sh/setup-bun@'))).toEqual([]);
    expect(setup.filter((step) => step.uses === './.github/actions/bun')).toHaveLength(1);
  });
});
