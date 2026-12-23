// The ci-frozen-install codemod: `bin/setup.ts` as an older `x new` wrote it installs the committed
// lockfile on a runner, and each bare `bun install` step of ci.yml does; nothing else is touched.

import { describe, expect, test } from 'bun:test';
import { CI_WORKFLOW_PATH } from '../templates/github/ci.yml';
import { BIN_SCRIPTS, binFiles } from '../templates/scaffold-bin';
import { codemod, FROZEN_SETUP_EDIT } from './ci-frozen-install';
import { memoryCodemodApp } from './codemod';

const SETUP = BIN_SCRIPTS.setup;
const today = String(binFiles().find((file) => file.path === SETUP)?.contents);
const older = today.replace(FROZEN_SETUP_EDIT.to, FROZEN_SETUP_EDIT.from);

describe('unit · codemod ci-frozen-install', () => {
  test('bin/setup.ts becomes the one x new writes today, once', async () => {
    expect(older).not.toBe(today);
    const app = memoryCodemodApp({ [SETUP]: older });
    expect(await codemod.run(app)).toEqual({ changed: [SETUP], skipped: [] });
    expect(app.files[SETUP]).toBe(today);
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
  });

  test('a bare bun install step is frozen; any other install, and any other workflow, is kept', async () => {
    const steps = (install: string) =>
      `      - run: ${install}\n      - name: again\n        run: ${install}\n`;
    const own = [
      '      - run: bun install --production\n',
      '      - run: bun install && bun run build\n',
      '      # - run: bun install, as a laptop does\n',
      '      - run: bun install --frozen-lockfile\n',
    ].join('');
    const relock = '.github/workflows/relock.yml';
    const app = memoryCodemodApp({
      [CI_WORKFLOW_PATH]: `${steps('bun install')}${own}`,
      [relock]: steps('bun install'),
    });
    expect(await codemod.run(app)).toEqual({ changed: [CI_WORKFLOW_PATH], skipped: [] });
    expect(app.files[CI_WORKFLOW_PATH]).toBe(`${steps('bun install --frozen-lockfile')}${own}`);
    // A workflow that writes the lockfile needs the install that does.
    expect(app.files[relock]).toBe(steps('bun install'));
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
  });

  test('a setup of the app’s own is left alone, and one that binds onCi is told what to write', async () => {
    const mine = "await bun('install', '--frozen-lockfile');\n";
    const app = memoryCodemodApp({ [SETUP]: mine });
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
    const bound = `const onCi = true;\n${FROZEN_SETUP_EDIT.from}`;
    const held = memoryCodemodApp({ [SETUP]: bound });
    const result = await codemod.run(held);
    expect(result.changed).toEqual([]);
    expect(result.skipped[0]?.reason).toContain("'--frozen-lockfile'");
    expect(held.files[SETUP]).toBe(bound);
  });
});
