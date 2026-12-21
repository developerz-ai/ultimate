// What a finished `x test` run says beyond its exit code: which files failed, read out of bun's own
// per-file headers, and the finding for a run in which every test skipped itself.

import { describe, expect, test } from 'bun:test';
import type { TestService } from '@ultimat3/testing';
import { TEST_SERVICE_ENV, TEST_SERVICES_START } from '@ultimat3/testing';
import { names } from './templates/naming';
import { TEST_ENV_PATH, testServicesFiles } from './templates/scaffold-test-services';
import { reproduceWords } from './test-reproduce';
import { allSkippedFinding, failingFiles, STARTED_SERVICES } from './test-verdict';

/** Bun 1.4's own output, `--parallel=2`, one failing file, one load error, one that only logged. */
const BUN_OUTPUT = [
  'bun test v1.4.4 (38afee6c8) 2x PARALLEL',
  '',
  'apps/web/a.test.ts:',
  'error: expect(received).toBe(expected)',
  '',
  '(fail) a bad [0.08ms]',
  '',
  'apps/web/d.test.ts:',
  'hello',
  '',
  'apps/web/c.test.ts:',
  '',
  '# Unhandled error between tests',
  'error: load boom',
  '',
  ' 2 pass',
  ' 2 fail',
  'Ran 5 tests across 4 files. [26.00ms]',
].join('\n');

const FILES = [
  'apps/web/a.test.ts',
  'apps/web/b.test.ts',
  'apps/web/c.test.ts',
  'apps/web/d.test.ts',
];

describe('unit · failingFiles', () => {
  test('names each file whose section holds a failure, not one that only logged', () => {
    expect(failingFiles(BUN_OUTPUT, FILES)).toEqual(['apps/web/a.test.ts', 'apps/web/c.test.ts']);
  });

  test('a header naming no file of the run is not a file', () => {
    expect(failingFiles('other.ts:\n(fail) x\n', FILES)).toEqual([]);
  });

  test('a run that printed no header names nothing', () => {
    expect(failingFiles('ran', FILES)).toEqual([]);
  });
});

describe('unit · allSkippedFinding', () => {
  test('a service variable the children lack is named, and the fix starts the services first', () => {
    const finding = allSkippedFinding({
      type: 'live',
      skipped: 3,
      files: ['apps/web/a.live.test.ts'],
      env: {},
      rerun: ['test', 'live', '--workers', '1'],
    });
    expect(finding.code).toBe('X_TEST_FAILED');
    expect(finding.cause).toContain('0 of 3');
    expect(finding.cause).toContain('TEST_DATABASE_URL');
    expect(finding.fix).toStartWith(`${TEST_SERVICES_START} && x test live --workers 1   # `);
  });

  test('every service set: the fix shows each skip condition in the files that ran', () => {
    const finding = allSkippedFinding({
      skipped: 1,
      files: ['apps/web/a.test.ts'],
      env: {
        TEST_DATABASE_URL: 'postgres://x',
        TEST_REDIS_URL: 'redis://x',
        TEST_NATS_URL: 'nats://x',
        TEST_SMTP_URL: 'smtp://x',
      },
      rerun: ['test', '--workers', '1'],
    });
    expect(finding.cause).not.toContain('TEST_DATABASE_URL');
    expect(finding.fix.startsWith('grep -nE ')).toBe(true);
    expect(finding.fix).toContain('apps/web/a.test.ts');
  });
});

// An app never told to start what its test stack does not ship: `x new`'s compose has no SMTP
// server, so an unset TEST_SMTP_URL beside every shipped service set is no reason to start it.
describe('unit · allSkippedFinding names only the services the start command starts', () => {
  const shipped = {
    TEST_DATABASE_URL: 'postgres://x',
    TEST_REDIS_URL: 'redis://x',
    TEST_NATS_URL: 'nats://x',
  };

  test('an unset service the scaffold ships no server for is not named, nor started', () => {
    const finding = allSkippedFinding({
      skipped: 1,
      files: ['apps/web/a.test.ts'],
      env: shipped,
      rerun: ['test', '--workers', '1'],
    });
    expect(finding.cause).not.toContain('TEST_SMTP_URL');
    expect(finding.fix).not.toContain(TEST_SERVICES_START);
    expect(finding.fix.startsWith('grep -nE ')).toBe(true);
  });

  test('with nothing set, only the shipped services are named', () => {
    const finding = allSkippedFinding({
      skipped: 1,
      files: ['apps/web/a.test.ts'],
      env: {},
      rerun: ['test', '--workers', '1'],
    });
    expect(finding.cause).toContain('TEST_DATABASE_URL, TEST_REDIS_URL, TEST_NATS_URL unset');
    expect(finding.cause).not.toContain('TEST_SMTP_URL');
  });

  test('each service it names is one the scaffold env file points at, and only those', () => {
    const file = testServicesFiles(names('shop')).find((each) => each.path === TEST_ENV_PATH);
    const env = typeof file?.contents === 'string' ? file.contents : '';
    const written = Object.values(TEST_SERVICE_ENV).filter((key) =>
      new RegExp(`^${key}=`, 'm').test(env),
    );
    expect(written.length).toBeGreaterThan(0);
    expect(STARTED_SERVICES.map((service) => TEST_SERVICE_ENV[service])).toEqual(written);
  });
});

// What the skipped files declared, when it could be read: only those services are named, and a
// service no scaffold starts is told what to add, never handed a start command that skips again.
describe('unit · allSkippedFinding over the services the files declared', () => {
  const finding = (declared: readonly TestService[], env = {}) =>
    allSkippedFinding({
      type: 'live',
      skipped: 2,
      files: ['apps/web/mail.live.test.ts'],
      env,
      rerun: ['test', 'live', '--workers', '1'],
      declared,
    });

  test('an SMTP-only run names TEST_SMTP_URL alone, and says to add the server', () => {
    const smtp = finding(['smtp']);
    expect(smtp.cause).toContain('TEST_SMTP_URL');
    expect(smtp.cause).not.toContain('TEST_DATABASE_URL');
    expect(smtp.fix).not.toContain(TEST_SERVICES_START);
    expect(smtp.fix).toContain('docker/docker-compose.test.yml');
    expect(smtp.fix).toContain('x new');
    expect(smtp.fix).toContain('x test live --workers 1');
  });

  test('a declared started service alone is named, and the fix starts the stack', () => {
    const pg = finding(['postgres']);
    expect(pg.cause).toContain('TEST_DATABASE_URL unset');
    expect(pg.cause).not.toContain('TEST_REDIS_URL');
    expect(pg.fix).toStartWith(`${TEST_SERVICES_START} && x test live --workers 1   # `);
  });

  test('both kinds: start the stack, and the comment says what to add for SMTP', () => {
    const both = finding(['postgres', 'smtp']);
    expect(both.fix).toStartWith(`${TEST_SERVICES_START} && x test live --workers 1   # `);
    expect(both.fix).toContain('TEST_SMTP_URL');
  });

  test('declared and all set, or none declared: the grep over each skip condition', () => {
    expect(finding(['smtp'], { TEST_SMTP_URL: 'smtp://x' }).fix).toStartWith('grep -nE ');
    expect(finding([]).fix).toStartWith('grep -nE ');
  });
});

test('unit · an untyped, filtered run reruns its own filter once the services are up', () => {
  const finding = allSkippedFinding({
    skipped: 1,
    files: ['apps/web/a.test.ts'],
    env: {},
    rerun: ['test', '--filter', 'apps/web/', '--workers', '1'],
  });
  expect(finding.fix).toStartWith(
    `${TEST_SERVICES_START} && x test --filter apps/web/ --workers 1   # `,
  );
});

// `--affected`, `--sample` and a passthrough decide which files and tests exist: a rebuilt
// `x test <type> --filter` ran a broader suite, the real reproduction left inside the comment.
test('unit · the rerun after the services start is the run itself, every selector kept', () => {
  const rerun = reproduceWords({
    type: 'live',
    sample: 3,
    affected: { base: 'main', dirty: false },
    workers: 1,
    passthrough: ['-t', 'one name'],
  });
  const finding = allSkippedFinding({
    type: 'live',
    skipped: 2,
    files: ['a.live.test.ts'],
    env: {},
    rerun,
  });
  expect(finding.fix).toStartWith(
    `${TEST_SERVICES_START} && x test live --sample 3 --affected --base main --workers 1 -- -t 'one name'   # `,
  );
});
