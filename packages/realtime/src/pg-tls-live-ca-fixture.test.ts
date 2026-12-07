// The CA path the live TLS test reads is the same from every worktree of one shared stack, and is
// rebased only onto a running container that is the server the test dials.

import { describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory API; the cwd test needs a directory every platform has.
import { tmpdir } from 'node:os';
// why: Bun ships no path API; the expected paths are the platform's own joins.
import { join, resolve } from 'node:path';
import {
  INSPECT_FORMAT,
  type Inspect,
  resolveRootCert,
  runningComposeWorkingDir,
  spawnInspect,
  TLS_CONTAINER,
} from './pg-tls-live-ca-fixture';

const ROOT = resolve('/work/ultimate');
const COMPOSE_DIR = join(ROOT, 'docker');
const URL_5440 = 'postgres://ultimate:ultimate@127.0.0.1:5440/postgres';

describe('resolveRootCert', () => {
  test('a relative path resolves against the project the running container belongs to', () => {
    expect(resolveRootCert('docker/.tls/ca.crt', COMPOSE_DIR)).toBe(
      join(ROOT, 'docker/.tls/ca.crt'),
    );
  });

  // The cwd never enters the answer: two worktrees (any process directory) read one CA.
  test('the answer is the same whichever directory the test runs from', () => {
    const originalCwd = process.cwd();
    try {
      const answers = [tmpdir(), originalCwd].map((dir) => {
        process.chdir(dir);
        return resolveRootCert('docker/.tls/ca.crt', COMPOSE_DIR);
      });
      expect(new Set(answers).size).toBe(1);
    } finally {
      process.chdir(originalCwd);
    }
  });

  test('an absolute path is the operator’s own and is never rewritten', () => {
    const absolute = resolve('/etc/ssl/ca.crt');
    expect(resolveRootCert(absolute, COMPOSE_DIR)).toBe(absolute);
  });

  test('no container that is this server leaves the path as written, for CI’s own checkout', () => {
    expect(resolveRootCert('docker/.tls/ca.crt', undefined)).toBe('docker/.tls/ca.crt');
    expect(resolveRootCert('docker/.tls/ca.crt', '')).toBe('docker/.tls/ca.crt');
  });

  test('an unset path stays unset', () => {
    expect(resolveRootCert(undefined, COMPOSE_DIR)).toBeUndefined();
    expect(resolveRootCert('', COMPOSE_DIR)).toBe('');
  });
});

/** An inspect that answers `stdout` and records the argv it was handed. */
const answering = (stdout: string, exitCode = 0) => {
  const asked: string[][] = [];
  const inspect: Inspect = (argv) => {
    asked.push([...argv]);
    return { exitCode, stdout };
  };
  return { asked, inspect };
};

describe('runningComposeWorkingDir', () => {
  test('a running container publishing the dialled port names its compose directory', () => {
    const { asked, inspect } = answering(`true|${COMPOSE_DIR}|127.0.0.1:5440 127.0.0.2:5440 \n`);
    expect(runningComposeWorkingDir(URL_5440, inspect)).toBe(COMPOSE_DIR);
    expect(asked).toEqual([['docker', 'inspect', TLS_CONTAINER, '--format', INSPECT_FORMAT]]);
    expect(INSPECT_FORMAT).toBe(
      '{{.State.Running}}|{{index .Config.Labels "com.docker.compose.project.working_dir"}}|' +
        '{{range $p, $b := .NetworkSettings.Ports}}{{range $b}}{{.HostIp}}:{{.HostPort}} {{end}}{{end}}',
    );
  });

  // A standalone server of the operator's on another port is not the shared stack's: its CA is
  // the operator's, read as written.
  test('a container that does not publish the dialled port is not this server', () => {
    const { inspect } = answering(`true|${COMPOSE_DIR}|127.0.0.1:5440 \n`);
    expect(
      runningComposeWorkingDir('postgres://u:p@localhost:5433/postgres', inspect),
    ).toBeUndefined();
    expect(runningComposeWorkingDir('postgres://u:p@localhost/postgres', inspect)).toBeUndefined();
  });

  // A remote server on the same port as the local stack is not the local stack: its CA is its own.
  test('a host the container does not bind is not this server, whatever the port', () => {
    const { inspect } = answering(`true|${COMPOSE_DIR}|127.0.0.1:5440 0.0.0.0:5441 \n`);
    for (const url of [
      'postgres://u:p@db.example.com:5440/postgres',
      'postgres://u:p@db.example.com:5441/postgres',
      'postgres://u:p@127.0.0.2:5440/postgres',
    ]) {
      expect(runningComposeWorkingDir(url, inspect)).toBeUndefined();
    }
  });

  test('localhost reaches a loopback or wildcard binding; a loopback address, a wildcard one', () => {
    const { inspect } = answering(`true|${COMPOSE_DIR}|127.0.0.2:5440 0.0.0.0:5441 :::5442 \n`);
    for (const url of [
      'postgres://u:p@localhost:5440/postgres',
      'postgres://u:p@localhost:5441/postgres',
      'postgres://u:p@127.0.0.1:5441/postgres',
      'postgres://u:p@[::1]:5442/postgres',
    ]) {
      expect(runningComposeWorkingDir(url, inspect)).toBe(COMPOSE_DIR);
    }
  });

  test('a URL with no port dials 5432', () => {
    const { inspect } = answering(`true|${COMPOSE_DIR}|0.0.0.0:5432 \n`);
    expect(runningComposeWorkingDir('postgres://u:p@localhost/postgres', inspect)).toBe(
      COMPOSE_DIR,
    );
  });

  // A stopped container keeps its labels and its port map: it serves nothing.
  test('a stopped container is nothing running', () => {
    const { inspect } = answering(`false|${COMPOSE_DIR}|127.0.0.1:5440 \n`);
    expect(runningComposeWorkingDir(URL_5440, inspect)).toBeUndefined();
  });

  test('no such container, or one with no label, is nothing running', () => {
    expect(runningComposeWorkingDir(URL_5440, answering('', 1).inspect)).toBeUndefined();
    expect(
      runningComposeWorkingDir(URL_5440, answering('true||127.0.0.1:5440 \n').inspect),
    ).toBeUndefined();
    expect(runningComposeWorkingDir(URL_5440, answering('true\n').inspect)).toBeUndefined();
  });

  test('no URL, or one that does not parse, asks docker nothing', () => {
    const { asked, inspect } = answering(`true|${COMPOSE_DIR}|5440 \n`);
    expect(runningComposeWorkingDir(undefined, inspect)).toBeUndefined();
    expect(runningComposeWorkingDir('', inspect)).toBeUndefined();
    expect(runningComposeWorkingDir('not a url', inspect)).toBeUndefined();
    expect(asked).toEqual([]);
  });

  // A machine with no `docker` binary: the spawn itself throws, and the path is used as written.
  test('a docker binary that cannot be spawned is nothing running', () => {
    const missing: Inspect = (argv) => spawnInspect(['x-tls-ca-no-such-binary', ...argv.slice(1)]);
    expect(runningComposeWorkingDir(URL_5440, missing)).toBeUndefined();
  });
});

describe('spawnInspect', () => {
  test('runs the argv and answers its exit code and whole stdout', () => {
    expect(
      spawnInspect([process.execPath, '-e', 'process.stdout.write("true|dir|5440 ")']),
    ).toEqual({ exitCode: 0, stdout: 'true|dir|5440 ' });
  });
});
