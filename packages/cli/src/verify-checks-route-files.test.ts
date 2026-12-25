// The route-file rider in the `boundaries` step: a page no scan reads is said on the step as a
// warning, and never fails it on `main`. What counts as one is `app-boundaries-route-files.test.ts`'s.

import { afterAll, expect, test } from 'bun:test';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { tempTrees } from '@ultimat3/testing';
import { VERIFY_STEPS } from './cmd-verify';
import { exec } from './exec';

const trees = tempTrees();
afterAll(() => trees.dispose());

const PAGE =
  "import { defineRoute } from '@ultimat3/render';\nexport const config = defineRoute({});\n";
const step = VERIFY_STEPS.find((candidate) => candidate.name === 'boundaries');

test('unit · boundaries warns about a page outside site/ and app/, and its code never fails the step', async () => {
  const root = trees.make('route-files-step-');
  await Bun.write(join(root, 'app.config.ts'), "export const config = { name: 'refapp' };\n");
  await Bun.write(join(root, 'package.json'), '{"name":"refapp"}\n');
  await Bun.write(join(root, 'apps/web/app/rooms/page.tsx'), PAGE);
  const lines = async () => {
    const outcome = await step?.run({ root, runner: exec });
    expect(outcome?.findings.map((finding) => finding.code)).not.toContain('X_ROUTE_FILE_INVALID');
    return (outcome?.warnings ?? []).filter((line) => line.startsWith('X_ROUTE_FILE_INVALID'));
  };
  expect(await lines()).toEqual([]);
  await Bun.write(join(root, 'apps/web/bookings/page.tsx'), PAGE);
  const [line, ...more] = await lines();
  expect(line).toContain('apps/web/bookings/page.tsx');
  expect(line).toContain('mv -n');
  expect(more).toEqual([]);
});
