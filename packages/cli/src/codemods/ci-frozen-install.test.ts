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

  test('a bare bun install step is frozen; one inside a command is listed, and any other workflow is kept', async () => {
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
    const { changed, skipped } = await codemod.run(app);
    expect(changed).toEqual([CI_WORKFLOW_PATH]);
    expect(skipped.map((one) => one.path)).toEqual([CI_WORKFLOW_PATH]);
    expect(skipped[0]?.reason).toContain('bun install && bun run build');
    expect(app.files[CI_WORKFLOW_PATH]).toBe(`${steps('bun install --frozen-lockfile')}${own}`);
    // A workflow that writes the lockfile needs the install that does.
    expect(app.files[relock]).toBe(steps('bun install'));
    expect(await codemod.run(app)).toEqual({ changed: [], skipped });
  });

  // The declaration it writes is legal between statements and nowhere else: after `if (…)` the file
  // no longer parsed, and in a function its lines landed at column 0, which the app's lint refuses.
  test.each([
    ['behind a condition', `if (!skip) ${FROZEN_SETUP_EDIT.from}`],
    ['in a function', `async function main() {\n  ${FROZEN_SETUP_EDIT.from}}\nawait main();\n`],
    ['after a condition on the line above', `if (!skip)\n  ${FROZEN_SETUP_EDIT.from}`],
    ['twice', FROZEN_SETUP_EDIT.from.repeat(2)],
    ['in the app’s own quotes', 'await bun("install");\n'],
    ['without its semicolon', "await bun('install')\n"],
    ['in a file that does not parse', `const = 1;\n${FROZEN_SETUP_EDIT.from}`],
  ])('an install %s is left, with the lines to paste', async (_shape, source) => {
    const app = memoryCodemodApp({ [SETUP]: source });
    const { changed, skipped } = await codemod.run(app);
    expect(changed).toEqual([]);
    expect(app.files[SETUP]).toBe(source);
    expect(skipped.map((one) => one.path)).toEqual([SETUP]);
    // Both lines are legal where the reason puts them, whatever stands around the install.
    const paste = FROZEN_SETUP_EDIT.to.trimEnd().split('\n').slice(-2);
    for (const line of paste) expect(skipped[0]?.reason).toContain(line);
  });

  test.each([
    ["await bun(...(process.env.CI ? ['install', '--frozen-lockfile'] : ['install']));\n"],
    ["await bun('install', ...(process.env.CI ? ['--frozen-lockfile'] : []));\n"],
    [
      "const flags = process.env.CI ? ['--frozen-lockfile'] : [];\nawait bun('install', ...flags);\n",
    ],
    [
      "if (process.env.CI) await bun('install', '--frozen-lockfile');\nelse await bun('install');\n",
    ],
    ["if (process.env.CI) await bun('ci');\nelse await bun('install');\n"],
    ["await (Bun.env.CI ? $`bun install --frozen-lockfile` : bun('install'));\n"],
    [FROZEN_SETUP_EDIT.to.replace('process.env.CI', "process.env['CI']")],
  ])('an install frozen in the app’s own words is not touched or listed: %j', async (source) => {
    const app = memoryCodemodApp({ [SETUP]: source });
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
    expect(app.files[SETUP]).toBe(source);
  });

  test('a comment that names the flag freezes nothing', async () => {
    const note = '// --frozen-lockfile, one day\n';
    const app = memoryCodemodApp({ [SETUP]: `${note}${FROZEN_SETUP_EDIT.from}` });
    expect((await codemod.run(app)).changed).toEqual([SETUP]);
    expect(app.files[SETUP]).toBe(`${note}${FROZEN_SETUP_EDIT.to}`);
  });

  test('an app whose bunfig.toml freezes every install owes nothing', async () => {
    const app = memoryCodemodApp({
      'bunfig.toml': '[install]\nfrozenLockfile = true\n',
      [SETUP]: FROZEN_SETUP_EDIT.from,
      [CI_WORKFLOW_PATH]: '      - run: bun install\n',
    });
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
  });

  test('an install named in a string alone is no install', async () => {
    const doc = `const doc = \`\n${FROZEN_SETUP_EDIT.from}\`;\n`;
    const app = memoryCodemodApp({ [SETUP]: doc });
    expect(await codemod.run(app)).toEqual({ changed: [], skipped: [] });
    expect(app.files[SETUP]).toBe(doc);
  });

  test('a last line with no newline after it is edited, and gains none', async () => {
    const app = memoryCodemodApp({ [SETUP]: FROZEN_SETUP_EDIT.from.trimEnd() });
    expect((await codemod.run(app)).changed).toEqual([SETUP]);
    expect(app.files[SETUP]).toBe(FROZEN_SETUP_EDIT.to.trimEnd());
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
