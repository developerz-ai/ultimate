// A codemod repaired after its release reaches only the apps that have not passed that release: a hop
// runs what comes after the version it leaves. So one an app may owe again moves to the release that
// repaired it. Each row is an app on 33.2.0 whose hop said nothing of the file, and must now.

import { describe, expect, test } from 'bun:test';
import { CI_WORKFLOW_PATH } from '../templates/github/ci.yml';
import { memoryCodemodApp } from './codemod';
import { runCodemods } from './engine';
import { offline } from './every-codemod-fixture';
import { CODEMODS } from './index';

const lines = (...text: readonly string[]): string => `${text.join('\n')}\n`;
const CLI = { devDependencies: { '@ultimat3/cli': '33.2.0' } };
const IGNORE = 'docker/Dockerfile.dockerignore';

/** The codemod, the file it passed over on the way to 33.2.0, and what is in it. */
const PASSED_OVER: readonly (readonly [string, string, string])[] = [
  ['dockerignore-tests', IGNORE, 'node_modules\n**/*.test.{ts,tsx}\n'],
  [
    'advisory-overrides',
    'package.json',
    `${JSON.stringify({ ...CLI, overrides: { parse5: '7.2.0' } }, null, 2)}\n`,
  ],
  [
    'ci-dead-plan',
    CI_WORKFLOW_PATH,
    lines(
      'jobs:',
      '  verify:',
      '    needs: [plan, part]',
      '    steps:',
      '      - run: bun run verify merge parts/*',
    ),
  ],
  [
    'ci-frozen-install',
    CI_WORKFLOW_PATH,
    lines('jobs:', '  verify:', '    steps:', '      - run: bun install && bun run setup'),
  ],
  ['dev-session-secret', '.env.development', 'SESSION_SECRET=short\n'],
];

const hop = async (files: Record<string, string>) => {
  const app = memoryCodemodApp(files);
  const codemods = CODEMODS.map(offline);
  const report = await runCodemods({
    app,
    codemods,
    from: '33.2.0',
    to: '33.3.0',
    dryRun: false,
  });
  return { applied: report.applied, files: { ...app.files } };
};

describe('unit · a codemod repaired since 33.2.0 reaches an app already on it', () => {
  test.each(PASSED_OVER)('%s: %s', async (id, path, text) => {
    const first = await hop({ [path]: text });
    const said = first.applied.find((one) => one.id === id);
    expect([...(said?.changed ?? []), ...(said?.skipped ?? []).map((one) => one.path)]).toContain(
      path,
    );
    // Nobody ends up with a second copy of anything, however often the hop runs.
    const again = await hop(first.files);
    expect(again.files).toEqual(first.files);
    expect(again.applied.flatMap((one) => one.changed)).toEqual([]);
  });
});
