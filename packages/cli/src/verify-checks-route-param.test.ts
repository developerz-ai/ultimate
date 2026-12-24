// The route-param rider in the `boundaries` step: a page reading a `params` name its path does not
// declare is said on the step as a warning, and never fails it. What counts as such a read is
// `app-boundaries-params.test.ts`'s question.

import { expect, test } from 'bun:test';
// why: Bun ships no mkdtemp and no recursive remove.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { VERIFY_STEPS } from './cmd-verify';
import { exec } from './exec';

const PAGE = 'apps/web/app/tickets/[id]/page.tsx';
const step = VERIFY_STEPS.find((candidate) => candidate.name === 'boundaries');

test('unit · boundaries warns about a param the path does not declare, and stays green on it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'x-route-param-step-'));
  try {
    const page = (name: string): string =>
      `import { defineRoute } from '@ultimat3/render';\nexport const config = defineRoute({\n  load: ({ params }) => params.${name},\n});\n`;
    await Bun.write(join(root, 'app.config.ts'), "export const config = { name: 'refapp' };\n");
    await Bun.write(join(root, 'package.json'), '{"name":"refapp"}\n');
    const lines = async (name: string) => {
      await Bun.write(join(root, PAGE), page(name));
      const outcome = await step?.run({ root, runner: exec });
      expect(outcome?.findings.map((finding) => finding.code)).not.toContain(
        'X_ROUTE_PARAM_UNKNOWN',
      );
      return (outcome?.warnings ?? []).filter((line) => line.startsWith('X_ROUTE_PARAM_UNKNOWN'));
    };
    const [line, ...more] = await lines('ticketId');
    expect(line).toContain(`${PAGE}:3 reads params.ticketId`);
    expect(more).toEqual([]);
    expect(await lines('id')).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
