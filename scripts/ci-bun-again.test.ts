// `.github/actions/bun`: Bun's download asked for once more. GitHub refused one with 403 (run
// 51832559730), `setup-bun` asks again for none, and one refused job is a red run. Held here: the
// two tries install the same thing, the second runs only after a refused first, and it is the
// step's own verdict: nothing follows that could turn a second refusal green.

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

describe('unit · Bun is asked for once more when its download is refused', () => {
  test('one pin and one version, and the second only after a refused first', async () => {
    const steps = await stepsOf('bun');
    expect(steps).toHaveLength(3);
    const [first, pause, second] = steps;
    expect(first?.uses).toMatch(/^oven-sh\/setup-bun@[0-9a-f]{40}$/);
    expect(first?.['continue-on-error']).toBe(true);
    expect(first?.if).toBeUndefined();

    const refused = `steps.${first?.id}.outcome == 'failure'`;
    expect([pause?.if, second?.if]).toEqual([refused, refused]);
    expect(pause?.run).toContain('::notice::');
    expect({ uses: second?.uses, with: second?.with }).toEqual({
      uses: first?.uses,
      with: first?.with,
    });
    expect(second?.['continue-on-error']).toBeUndefined();
  });

  test('every setup starts with it, and downloads Bun by no other way', async () => {
    const setup = await stepsOf('setup');
    expect(setup.filter((step) => step.uses?.startsWith('oven-sh/setup-bun@'))).toEqual([]);
    expect(setup.filter((step) => step.uses === './.github/actions/bun')).toHaveLength(1);
  });
});
