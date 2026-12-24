// The ci-dead-plan codemod: the verdict job of an older `x new` runs when the plan job died, an
// app's own clause on it kept; a condition this cannot restate is told what to write.

import { describe, expect, test } from 'bun:test';
import { CI_WORKFLOW_PATH } from '../templates/github/ci.yml';
import { codemod, DEAD_PLAN_NOTE } from './ci-dead-plan';
import { memoryCodemodApp } from './codemod';

/** The jobs as 33.1 wrote them, the verdict's condition the case's. */
const workflow = (condition: string, note = '') => `on:
  push:

jobs:
  plan:
    runs-on: ubuntu-latest
    steps:
      - run: bun run verify plan --json
  gate:
    needs: plan
    if: needs.plan.result == 'success'
    steps:
      - run: bun run verify --only "$ONLY"

  verify:
    needs: [plan, gate]
${note}    if: ${condition}
    steps:
      - run: bun run verify merge "$RUNNER_TEMP"/parts/*.json
`;
const run = async (text: string) => {
  const app = memoryCodemodApp({ [CI_WORKFLOW_PATH]: text });
  return { result: await codemod.run(app), after: app.files[CI_WORKFLOW_PATH], app };
};

describe('unit · codemod ci-dead-plan', () => {
  test('the verdict runs after a plan that died; the gate job is left as it is, once', async () => {
    const old = workflow(`\${{ !cancelled() && needs.plan.result == 'success' }}`);
    const { result, after, app } = await run(old);
    expect(result).toEqual({ changed: [CI_WORKFLOW_PATH], skipped: [] });
    expect(after).toBe(
      workflow(`\${{ !cancelled() && needs.plan.result != 'skipped' }}`, DEAD_PLAN_NOTE),
    );
    expect(Bun.YAML.parse(after ?? '')).toHaveProperty('jobs.verify.needs', ['plan', 'gate']);
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
  });

  test('a clause the app added stays', async () => {
    const own = "&& needs.plan.outputs.docs_only != 'true' }}";
    const { after } = await run(
      workflow(`\${{ !cancelled() && needs.plan.result == 'success' ${own}`),
    );
    expect(after).toContain(`if: \${{ !cancelled() && needs.plan.result != 'skipped' ${own}\n`);
  });

  test('a condition that skips the job for another reason too is reported, never half fixed', async () => {
    for (const condition of [
      "needs.plan.result == 'success'",
      `\${{ !cancelled() && (needs.plan.result == 'success' || inputs.force) }}`,
    ]) {
      const { result, after } = await run(workflow(condition));
      expect(result.changed).toEqual([]);
      expect(result.skipped[0]?.reason).toContain("needs.plan.result != 'skipped'");
      expect(after).toBe(workflow(condition));
    }
  });

  test('a workflow with no such job, or none, is nothing', async () => {
    const whole = 'jobs:\n  gate:\n    steps:\n      - run: bun run verify\n';
    for (const text of [whole, workflow(`\${{ always() }}`)]) {
      const { result, after } = await run(text);
      expect(result).toEqual({ changed: [], skipped: [] });
      expect(after).toBe(text);
    }
    expect(await codemod.run(memoryCodemodApp({}))).toEqual({ changed: [], skipped: [] });
  });
});
