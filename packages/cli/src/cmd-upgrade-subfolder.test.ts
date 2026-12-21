// An app in a subfolder of a larger repository (#1812): the hop rewrites the Bun pins under the app
// root and none above it. A pin the app inherits (an ancestor's file, the repository's workflows) is
// reported by hand; a sibling stack's pin is not this app's at all, so it is neither edited nor named.

import { afterEach, describe, expect, test } from 'bun:test';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import {
  emptyFixture,
  git,
  REQUIRED_BUN,
  recording,
  removeFixtures,
  run,
} from './cmd-upgrade-fixture';

afterEach(removeFixtures);

const OUTSIDE: Readonly<Record<string, string>> = {
  '.bun-version': '1.3.14\n',
  '.github/workflows/ci.yml': "        bun-version: '1.3.14'\n",
  'stacks/api/stack.yml': 'image: oven/bun:1.3-alpine\n',
  'stacks/api/package.json': `${JSON.stringify({ name: 'api', engines: { bun: '>=1.3.0' } }, null, 2)}\n`,
};

const APP: Readonly<Record<string, string>> = {
  'console/app.config.ts': 'export const config = {};\n',
  'console/package.json': `${JSON.stringify(
    {
      name: 'console',
      engines: { bun: '>=1.3.0' },
      dependencies: { '@ultimat3/cli': '^19.4.0', '@ultimat3/core': '^19.4.0' },
    },
    null,
    2,
  )}\n`,
  'console/.bun-version': '1.3.14\n',
  'console/docker/Dockerfile': 'FROM oven/bun:1.3-alpine AS deps\n',
};

async function monorepo(): Promise<string> {
  const dir = emptyFixture();
  const files = Object.entries({ ...OUTSIDE, ...APP });
  await Promise.all(files.map(([path, text]) => Bun.write(join(dir, path), text)));
  await git(dir, 'init', '-q');
  await git(dir, 'add', '-A');
  await git(dir, 'commit', '-qm', 'init');
  return dir;
}

describe('unit · x upgrade, an app in a subfolder of a larger repository', () => {
  test('edits the pins under the app root and never a byte outside it', async () => {
    const dir = await monorepo();
    const { output } = await run(join(dir, 'console'), recording().runner);
    expect(output.data?.bun.edited.map((edit) => edit.path).sort()).toEqual([
      '.bun-version',
      'docker/Dockerfile',
      'package.json',
    ]);
    expect(await Bun.file(join(dir, 'console/.bun-version')).text()).toBe(`${REQUIRED_BUN}\n`);
    for (const [path, text] of Object.entries(OUTSIDE)) {
      expect(await Bun.file(join(dir, path)).text()).toBe(text);
    }
  });

  test('an inherited pin is reported by hand; a sibling stack is not named', async () => {
    const dir = await monorepo();
    const { output } = await run(join(dir, 'console'), recording().runner);
    const manual = output.data?.bun.manual ?? [];
    expect(manual.map((site) => `${site.path}:${String(site.line)}`)).toEqual([
      '../.bun-version:1',
      '../.github/workflows/ci.yml:1',
    ]);
    for (const site of manual) expect(site.why).toContain('outside the app root');
  });

  test('a dry run reports the same, writing nothing', async () => {
    const dir = await monorepo();
    const { output } = await run(join(dir, 'console'), recording().runner, ['--dry-run']);
    expect(output.data?.bun.edited.every((edit) => !edit.path.startsWith('../'))).toBe(true);
    expect(output.data?.bun.manual.map((site) => site.path)).toEqual([
      '../.bun-version',
      '../.github/workflows/ci.yml',
    ]);
    expect(await git(dir, 'status', '--porcelain')).toBe('');
  });
});
