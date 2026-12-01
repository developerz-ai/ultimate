// The CA path the live TLS test reads is the same from every worktree of one shared stack.
import { describe, expect, test } from 'bun:test';
import {
  type Inspect,
  resolveRootCert,
  runningComposeWorkingDir,
  TLS_CONTAINER,
} from './pg-tls-live-ca-fixture';

const COMPOSE_DIR = '/work/ultimate/docker';

describe('resolveRootCert', () => {
  test('a relative path resolves against the project the running container belongs to', () => {
    expect(resolveRootCert('docker/.tls/ca.crt', COMPOSE_DIR)).toBe(
      '/work/ultimate/docker/.tls/ca.crt',
    );
  });

  // The cwd never enters the answer: two worktrees (any process directory) read one CA.
  test('the answer is the same whichever directory the test runs from', () => {
    const originalCwd = process.cwd();
    try {
      const answers = ['/', '/tmp', originalCwd].map((dir) => {
        process.chdir(dir);
        return resolveRootCert('docker/.tls/ca.crt', COMPOSE_DIR);
      });
      expect(new Set(answers).size).toBe(1);
    } finally {
      process.chdir(originalCwd);
    }
  });

  test('an absolute path is the operator’s own and is never rewritten', () => {
    expect(resolveRootCert('/etc/ca.crt', COMPOSE_DIR)).toBe('/etc/ca.crt');
  });

  test('no running container leaves the path as written, for CI’s own checkout', () => {
    expect(resolveRootCert('docker/.tls/ca.crt', undefined)).toBe('docker/.tls/ca.crt');
    expect(resolveRootCert('docker/.tls/ca.crt', '')).toBe('docker/.tls/ca.crt');
  });

  test('an unset path stays unset', () => {
    expect(resolveRootCert(undefined, COMPOSE_DIR)).toBeUndefined();
    expect(resolveRootCert('', COMPOSE_DIR)).toBe('');
  });
});

describe('runningComposeWorkingDir', () => {
  test('reads the compose working directory label of the TLS container', () => {
    const asked: string[][] = [];
    const inspect: Inspect = (argv) => {
      asked.push([...argv]);
      return { exitCode: 0, stdout: `${COMPOSE_DIR}\n` };
    };
    expect(runningComposeWorkingDir(inspect)).toBe(COMPOSE_DIR);
    expect(asked[0]?.slice(0, 3)).toEqual(['docker', 'inspect', TLS_CONTAINER]);
    expect(asked[0]?.at(-1)).toContain('com.docker.compose.project.working_dir');
  });

  test('no such container, or a container with no label, is nothing running', () => {
    expect(runningComposeWorkingDir(() => ({ exitCode: 1, stdout: '' }))).toBeUndefined();
    expect(runningComposeWorkingDir(() => ({ exitCode: 0, stdout: '\n' }))).toBeUndefined();
  });

  // A machine with no `docker` binary: the spawn itself throws, and the path is used as written.
  test('a docker binary that cannot be spawned is nothing running', () => {
    const missing: Inspect = () => {
      const run = Bun.spawnSync(['x-tls-ca-no-such-binary'], { timeout: 5_000 });
      return { exitCode: run.exitCode ?? 1, stdout: run.stdout.toString() };
    };
    expect(runningComposeWorkingDir(missing)).toBeUndefined();
  });

  test('the real docker answers a directory or nothing, never throws', () => {
    const dir = runningComposeWorkingDir();
    expect(dir === undefined || dir.length > 0).toBe(true);
  });
});
