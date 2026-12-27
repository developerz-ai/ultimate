// What the tests of `x doctor`'s word on a workflow share: an app that commits a manifest, a workflow
// of one job over it, and the step a warning prints.

import { expect } from 'bun:test';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import { MANIFEST_FILENAME } from '@ultimat3/manifest';
import { ciCheckoutWarnings } from './doctor-ci-checkout';
import type { Finding } from './output';
import { CI_WORKFLOW_PATH, githubFiles } from './templates/github/ci.yml';
import { names } from './templates/naming';

/** An app in `dir`, with a manifest and the gate behind its `verify` script. */
export const appIn = async (dir: string, scripts: Readonly<Record<string, string>> = {}) => {
  await Bun.write(join(dir, MANIFEST_FILENAME), '{}\n');
  const all = { verify: 'x verify', ...scripts };
  await Bun.write(join(dir, 'package.json'), JSON.stringify({ name: 'demo', scripts: all }));
};

/** What the doctor says of the app at `root`, whose one workflow is `text`. */
export const askedOf = async (root: string, text: string): Promise<readonly Finding[]> => {
  await Bun.write(join(root, CI_WORKFLOW_PATH), text);
  return ciCheckoutWarnings(root);
};

/** `${{ … }}`, as a workflow spells it. */
export const expression = (text: string): string => ['$', `{{ ${text} }}`].join('');

export const GATE = '- run: bun run verify';
export const STEPS = ['- uses: actions/checkout@v5', '- run: bun install', GATE];
/** A workflow of one job, `gate`. */
export const workflow = (steps: readonly string[] = STEPS, on = 'push', job = ''): string =>
  `name: ci\non: ${on}\njobs:\n  gate:\n    runs-on: ubuntu-latest\n${job}    steps:\n${steps
    .map((step) => `      ${step}\n`)
    .join('')}`;

export const scaffolded = String(
  githubFiles(names('demo-app')).find((one) => one.path === CI_WORKFLOW_PATH)?.contents,
);

/** The step a fix prints, which is the whole of it: what names the file is a comment of YAML's. */
export const stepOf = (warnings: readonly Finding[]): string => {
  expect(warnings).toHaveLength(1);
  return warnings[0]?.fix ?? expect.unreachable('the fix holds no step');
};
