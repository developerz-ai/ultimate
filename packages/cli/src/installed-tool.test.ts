// The gate runs the app's linter and compiler, or nothing. npm has other packages called `biome`
// and `tsc`, and in an app with no install the two steps asked `bunx` for exactly those.

import { afterEach, describe, expect, test } from 'bun:test';
// why: a temp root per test, and a stand-in that can be run; Bun ships no mkdtemp and no chmod.
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
// why: the test's scratch root.
import { tmpdir } from 'node:os';
// why: Bun ships no path primitives.
import { dirname, join } from 'node:path';
import type { Runner } from './exec';
import { exec } from './exec';
import { notInstalled, RUN_INSTALLED } from './installed-tool';
import { VERIFY_STEPS } from './verify-checks';
import { VERIFY_FLOOR_FILE } from './verify-floor';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
/** An app nobody installed: no `node_modules` at it or above it. */
const bare = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'x-no-install-'));
  roots.push(root);
  return root;
};

/** `bunx` as this Bun has it, with no tool of this repository on its PATH; a name nobody has. */
const real: Runner = ([, ...words], { cwd }) =>
  exec(['bunx', ...words.map((word) => (TOOLS.includes(word) ? NOBODYS : word))], {
    cwd,
    env: { PATH: dirname(Bun.which('bunx') ?? '') },
  });
const TOOLS = ['biome', 'tsc', 'tsgo'];
const NOBODYS = 'x-tool-nobody-publishes';

describe('the gate in an app with no install', () => {
  // was: "%s fetches nothing, and says what is missing"
  test.each([
    ['lint', 'biome', {}],
    ['typecheck', 'tsc', {}],
    ['typecheck', 'tsgo', { typecheckBin: 'tsgo' }],
  ] as const)(
    '%s fetches nothing, and names %s as missing',
    async (name, tool, floor) => {
      const root = bare();
      await Bun.write(join(root, VERIFY_FLOOR_FILE), JSON.stringify({ steps: [], ...floor }));
      const asked: (readonly string[])[] = [];
      const runner: Runner = (command, options) => {
        asked.push(command);
        return real(command, options);
      };
      const step = VERIFY_STEPS.find((one) => one.name === name);
      const outcome = await step?.run({ root, runner, env: {} });
      expect(asked.map((command) => command.slice(0, 3))).toEqual([[...RUN_INSTALLED, tool]]);
      expect(outcome?.ok).toBe(false);
      expect(outcome?.findings).toHaveLength(1);
      expect(outcome?.findings[0]?.cause).toStartWith(`${tool} is not installed here`);
      expect(outcome?.findings[0]?.fix).toStartWith('bun install   # then: x verify --only ');
    },
    30_000,
  );

  // Windows links a tool as an `.exe` shim, which no two lines of a test can write.
  test.skipIf(process.platform === 'win32')(
    'with an install, the one the app pinned runs, whatever else the PATH holds',
    async () => {
      const root = bare();
      const tool = async (dir: string, says: string): Promise<void> => {
        await Bun.write(join(dir, 'biome'), `#!/bin/sh\necho ${says}\n`);
        chmodSync(join(dir, 'biome'), 0o755);
      };
      await tool(join(root, 'node_modules', '.bin'), 'pinned');
      await tool(join(root, 'elsewhere'), 'global');
      const ran = await exec([...RUN_INSTALLED, 'biome'], {
        cwd: root,
        env: { PATH: `${join(root, 'elsewhere')}:${Bun.env['PATH'] ?? ''}` },
      });
      expect(ran.stdout).toBe('pinned\n');
    },
    30_000,
  );

  test('a tool that ran and failed is not a missing one', () => {
    const ran = {
      command: [],
      code: 1,
      ok: false,
      stdout: '',
      stderr: 'a.ts: 1 error',
      durationMs: 1,
    };
    const about = { tool: 'tsc', step: 'typecheck', code: 'X_TYPECHECK_FAILED' } as const;
    expect(notInstalled(ran, about)).toBeUndefined();
  });
});
