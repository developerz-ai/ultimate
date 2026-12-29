// Spawn the real entrypoint to check which CLI answers and what Bun options survive the handoff.

import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
// why: Bun has no mkdtemp and no recursive remove.
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { dirname, join } from 'node:path';
import { exec } from './exec';
import { KEEP_GLOBAL_CLI_ENV, LOCAL_CLI_BIN } from './local-cli';
import { cliVersion } from './registry';

// Each test cold-spawns the real `bin.ts`: a fresh process loading the CLI, which under coverage
// passed Bun's 5 s default (release 31.38.0's `packages (1/3)`). `cmd-impact.test.ts`'s budget.
const SPAWN_TIMEOUT_MS = 60_000;
setDefaultTimeout(SPAWN_TIMEOUT_MS);

const BIN = join(import.meta.dir, 'bin.ts');
const CANARY = 'the-app-cli-answered';

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const appHolding = async (
  version: string,
  localSource = `console.log(${JSON.stringify(CANARY)});\n`,
  subdir = '',
): Promise<string> => {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'x-upgrade-handover-')));
  dirs.push(parent);
  const dir = join(parent, subdir);
  await Bun.write(join(dir, 'app.config.ts'), 'export const config = {};\n');
  await Bun.write(join(dir, 'package.json'), '{ "dependencies": {} }\n');
  await Bun.write(join(dir, LOCAL_CLI_BIN), localSource);
  await Bun.write(
    join(dir, 'node_modules/@ultimat3/cli/package.json'),
    JSON.stringify({ name: '@ultimat3/cli', version }),
  );
  return dir;
};

const x = async (cwd: string, ...args: readonly string[]) =>
  exec([process.execPath, BIN, ...args], { cwd });

describe('unit · the newest CLI, run in an app whose own CLI is older', () => {
  test('upgrade stays in the CLI that was invoked and answers from it', async () => {
    const dir = await appHolding('6.0.0');
    const result = await x(dir, 'upgrade', '--json');
    expect(result.stdout).not.toContain(CANARY);
    // The directory is no repository, so its first refusal proves whose code ran: an app CLI below
    // this slice has no such code, only `X_NOT_IMPLEMENTED`.
    expect(JSON.parse(result.stdout).findings[0].code).toBe('X_UPGRADE_DIRTY_TREE');
    expect(result.code).toBe(1);
  });

  test('--cwd decides which app, from anywhere', async () => {
    const dir = await appHolding('6.0.0');
    const result = await x(tmpdir(), 'upgrade', '--json', '--cwd', dir);
    expect(JSON.parse(result.stdout).findings[0].code).toBe('X_UPGRADE_DIRTY_TREE');
  });

  test('every other command still goes to the app CLI: one process, one registry', async () => {
    const dir = await appHolding('6.0.0');
    expect((await x(dir, 'doctor', '--json')).stdout).toContain(CANARY);
  });

  test('an app CLI at this same version answers upgrade itself', async () => {
    const dir = await appHolding(cliVersion());
    expect((await x(dir, 'upgrade', '--json')).stdout).toContain(CANARY);
  });
});

describe('unit · Bun runtime options survive the app CLI handoff', () => {
  const localApp = () =>
    appHolding(
      cliVersion(),
      `import { dispatch } from ${JSON.stringify(join(import.meta.dir, 'dispatch.ts'))};
import { writeErrorLine, writeLine } from ${JSON.stringify(join(import.meta.dir, 'write-line.ts'))};
process.exit(await dispatch({
  argv: Bun.argv.slice(2), cwd: process.cwd(), env: Bun.env, bunVersion: Bun.version,
  write: writeLine, writeError: writeErrorLine,
}));`,
    );

  async function heavyRun(cwd: string, ...flags: string[]) {
    const result = await exec(
      [
        process.execPath,
        ...flags,
        BIN,
        'heavy',
        'run',
        '--',
        process.execPath,
        // The workload must report its inherited environment, not load the fixture's .env itself.
        '--no-env-file',
        '-e',
        'console.log(JSON.stringify([Bun.env.HANDOFF_EXPORTED, Bun.env.HANDOFF_DOTENV]));',
      ],
      {
        cwd,
        env: {
          [KEEP_GLOBAL_CLI_ENV]: undefined,
          HANDOFF_EXPORTED: 'from-shell',
          HANDOFF_DOTENV: undefined,
          ULTIMATE_HEAVY_MEMORY: '0',
        },
      },
    );
    expect(result.stderr).toContain(
      `x: using the app's own @ultimat3/cli at ${join(cwd, LOCAL_CLI_BIN)}`,
    );
    expect(result.code).toBe(0);
    return result;
  }

  test('--no-env-file keeps the shell variable without leaking dotenv into heavy run', async () => {
    const dir = await localApp();
    await Bun.write(join(dir, '.env'), 'HANDOFF_DOTENV=yes\n');
    expect((await heavyRun(dir)).stdout).toBe('["from-shell","yes"]\n');
    expect((await heavyRun(dir, '--no-env-file')).stdout).toBe('["from-shell",null]\n');
  });

  test('--config runs the configured preload in the app-local CLI', async () => {
    const dir = await localApp();
    await Bun.write(join(dir, 'custom.toml'), 'preload = ["./preload.ts"]\n');
    await Bun.write(
      join(dir, 'preload.ts'),
      `if (Bun.argv[1] === ${JSON.stringify(join(dir, LOCAL_CLI_BIN))}) console.error('app-local preload ran');\n`,
    );
    const result = await heavyRun(dir, '--config=./custom.toml');
    expect(result.stderr).toContain('app-local preload ran');
  });

  test.each(['--cwd=app', '--cwd app'])(
    'Bun %s keeps the local CLI in the app',
    async (cwdFlag) => {
      const dir = await appHolding(cliVersion(), 'console.log(process.cwd());\n', 'app');
      const result = await exec([process.execPath, ...cwdFlag.split(' '), BIN, 'doctor'], {
        cwd: dirname(dir),
        env: { [KEEP_GLOBAL_CLI_ENV]: undefined },
      });
      expect(result.stderr).toContain(
        `x: using the app's own @ultimat3/cli at ${join(dir, LOCAL_CLI_BIN)}`,
      );
      expect(result.stdout).toBe(`${dir}\n`);
      expect(result.code).toBe(0);
    },
  );
});

describe('unit · cmd-upgrade.ts survives the install that replaces it', () => {
  test('nothing the command runs after `bun install` is loaded lazily', async () => {
    const files = [
      'cmd-upgrade',
      'upgrade-gate',
      'upgrade-pins',
      'upgrade-plan',
      'upgrade-registry',
    ];
    for (const file of files) {
      const source = await Bun.file(join(import.meta.dir, `${file}.ts`)).text();
      expect(source.replace(/\/\/.*$/gm, '')).not.toMatch(/\bimport\(/);
    }
  });
});
