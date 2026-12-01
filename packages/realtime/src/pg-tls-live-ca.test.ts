// The CA path the live TLS test reads is the same from every worktree of one shared stack.
import { describe, expect, test } from 'bun:test';
import { resolveRootCert } from './pg-tls-live-ca';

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
