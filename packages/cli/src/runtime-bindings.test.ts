// `x dev --json` is printed to a terminal, piped into a log and scraped by a script, and the three
// service bindings it reports come straight out of `DATABASE_URL`, `NATS_URL` and `S3_ENDPOINT` —
// every one of which is `scheme://user:password@host` in a real deployment. These cases are about
// the one thing that must never be in that report.

import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'; // why: Bun has no mkdtemp, no recursive remove, no directory probe and no sync write.
// why: `node:` by necessity: Bun has no temp-directory helper, and `resolveServices` creates `.x/`.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import { UltimateError } from '@ultimat3/core';
import { pgliteDataDir } from '@ultimat3/db';
import {
  embeddedLocation,
  eventsBinding,
  reportedUrls,
  resolveServices,
  TEST_STORAGE_ROOT_ENV,
} from './runtime-bindings';
import { safeUrlLabel } from './safe-url-label';

const withRoot = <T>(body: (root: string) => T): T => {
  const root = mkdtempSync(join(tmpdir(), 'x-services-'));
  try {
    return body(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

describe('unit · dev services · what a report may carry', () => {
  test('an external binding is reported without its password', () => {
    withRoot((root) => {
      const services = resolveServices(root, {
        DATABASE_URL: 'postgres://app:hunter2@db.internal:5432/app',
        NATS_URL: 'nats://token:s3cr3t@nats.internal:4222',
        S3_ENDPOINT: 'https://AKIA:supersecret@s3.internal',
      });
      // The bindings keep the real url — `runtime-queue.ts` has to connect with it. Only the REPORT
      // is redacted, so a leak here cannot be fixed by a caller remembering to redact.
      expect(services.db.url).toContain('hunter2');

      const reported = reportedUrls(services);
      expect(reported).toEqual({
        db: 'postgres://db.internal:5432/app',
        events: 'nats://nats.internal:4222',
        storage: 'https://s3.internal/',
      });
      for (const value of Object.values(reported)) {
        expect(value).not.toContain('hunter2');
        expect(value).not.toContain('s3cr3t');
        expect(value).not.toContain('supersecret');
      }
    });
  });

  test('an embedded binding still reads as the path a developer needs', () => {
    withRoot((root) => {
      const reported = reportedUrls(resolveServices(root, {}));
      // Redaction that hid the PGlite directory would make the report useless for the case it is
      // printed in most: "which database is this process talking to?"
      expect(reported.db).toBe(`pglite://${join(root, '.x', 'pgdata')}`);
      expect(reported.events).toBe('inproc://events');
      expect(reported.storage).toBe(`file://${join(root, '.x', 'storage')}`);
    });
  });

  test('a value that is not a url is reported as the binding, never verbatim', () => {
    // A hand-written credential with no scheme is exactly the string that fails to parse, so the
    // fallback may not be an echo of it.
    expect(safeUrlLabel('app:hunter2@db.internal/app', 'db')).toBe('db');
    expect(safeUrlLabel('', 'events')).toBe('events');
  });

  test('a query string is dropped: sslmode rides beside password', () => {
    expect(safeUrlLabel('postgres://u:p@h:5432/app?password=leak&sslmode=require', 'db')).toBe(
      'postgres://h:5432/app',
    );
  });
});

// `startServices` loads the app's own `app.config.ts`, so a boot needs the app ROOT and not
// only `.x/`. Carried rather than re-derived: a `dirname(stateDir)` that silently disagreed with
// `join(root, '.x')` above would be a path bug nothing catches.
test('the app root is carried, not left to be re-derived from stateDir', () => {
  const root = mkdtempSync(join(tmpdir(), 'x-dev-services-root-'));
  try {
    const services = resolveServices(root, {});
    expect(services.root).toBe(root);
    expect(services.stateDir).toBe(join(root, '.x'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// A throwaway state directory is how an e2e run boots the app without touching the developer's
// `.x/pgdata`: the database, the disk and the dev lock all move with it.
test('ULTIMATE_STATE_DIR moves the embedded database, the disk and the lock together', () => {
  const root = mkdtempSync(join(tmpdir(), 'x-dev-services-root-'));
  const state = mkdtempSync(join(tmpdir(), 'x-dev-services-state-'));
  try {
    const services = resolveServices(root, { ULTIMATE_STATE_DIR: state });
    expect(services.stateDir).toBe(state);
    expect(services.db.url).toBe(`pglite://${join(state, 'pgdata')}`);
    expect(services.storage.url).toBe(`file://${join(state, 'storage')}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  }
});

// A test process's uploads leave with its run: the preload publishes `ULTIMATE_TEST_STORAGE_ROOT`
// (`@ultimat3/testing`'s `storage-test-root.ts`) and removes it after the last file, so the built-in
// disk writes there under test — never into `.x/storage`, where one adopter held 14 GB of test bytes.
describe('the built-in disk in a test process', () => {
  const runRoot = '/tmp/x-test-storage/run-7';
  // Read off the source: the claim is off the testing barrel on purpose (`exported from nowhere`).
  test('reads the variable the testing preload publishes', async () => {
    const claim = join(import.meta.dir, '..', '..', 'testing', 'src', 'storage-test-root.ts');
    expect(await Bun.file(claim).text()).toContain(
      `export const TEST_STORAGE_ROOT_ENV = '${TEST_STORAGE_ROOT_ENV}';`,
    );
  });
  test.each([
    ['NODE_ENV=test', { NODE_ENV: 'test', ULTIMATE_TEST_STORAGE_ROOT: runRoot }, runRoot],
    ['ULTIMATE_ENV=test', { ULTIMATE_ENV: 'test', ULTIMATE_TEST_STORAGE_ROOT: runRoot }, runRoot],
    ['development', { NODE_ENV: 'development', ULTIMATE_TEST_STORAGE_ROOT: runRoot }, undefined],
    ['test with no run root', { NODE_ENV: 'test' }, undefined],
  ])('%s', (_name, env, expected) => {
    withRoot((root) => {
      const services = resolveServices(root, env);
      expect(services.storage.url).toBe(`file://${expected ?? join(root, '.x', 'storage')}`);
    });
  });
});

// A container with an external database and object store and no NATS runs non-root over a
// read-only app directory: in-process events keep nothing on disk, so `.x/` must not be created
// for them — the mkdir was an EACCES at boot over a directory that would have stayed empty.
test('in-process events alone create no state directory; an embedded database does', () => {
  withRoot((root) => {
    resolveServices(root, {
      DATABASE_URL: 'postgres://db:5432/app',
      S3_ENDPOINT: 'https://s3.example.test',
    });
    expect(existsSync(join(root, '.x'))).toBe(false);
    resolveServices(root, { S3_ENDPOINT: 'https://s3.example.test' });
    expect(existsSync(join(root, '.x'))).toBe(true);
  });
});

// The test run's own storage root is not the state directory: with an external database, nothing
// that binding resolves lives in `.x/`, so an uncreatable one must not refuse the boot.
test('an external database over the test storage root needs no state directory', () => {
  withRoot((root) => {
    const blocker = join(root, 'not-a-dir');
    writeFileSync(blocker, '');
    const services = resolveServices(root, {
      NODE_ENV: 'test',
      DATABASE_URL: 'postgres://db:5432/app',
      ULTIMATE_TEST_STORAGE_ROOT: join(root, 'run-7'),
      ULTIMATE_STATE_DIR: join(blocker, 'state'),
    });
    expect(services.storage.url).toBe(`file://${join(root, 'run-7')}`);
  });
});

// A read-only root filesystem (the chart's `readOnlyRootFilesystem: true`) with DATABASE_URL set
// and no S3_ENDPOINT died here on a bare EROFS/EACCES — every role, `ROLE=migrate` included —
// before `startStorage`'s coded refusal could run. A path under a FILE fails the same way as root.
test('a state directory that cannot be created is X_STORAGE_UNWRITABLE, naming both ways out', () => {
  withRoot((root) => {
    const blocker = join(root, 'not-a-dir');
    writeFileSync(blocker, '');
    let refused: unknown;
    try {
      resolveServices(root, {
        DATABASE_URL: 'postgres://db:5432/app',
        ULTIMATE_STATE_DIR: join(blocker, 'state'),
      });
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(UltimateError);
    expect(refused).toMatchObject({ code: 'X_STORAGE_UNWRITABLE' });
    const { cause, fix } = refused as UltimateError;
    expect(cause).toContain(join(blocker, 'state'));
    expect(fix).toContain('ULTIMATE_STATE_DIR');
    expect(fix).toContain('S3_ENDPOINT');
  });
});

// v31: `NATS_URL` alone selects the bus — the same rule the runtime's `selectTransport` obeys.
test('the events binding is NATS_URL: set is external, unset or blank is embedded', () => {
  expect(eventsBinding({ NATS_URL: 'nats://bus.internal:4222' })).toMatchObject({
    mode: 'external',
    url: 'nats://bus.internal:4222',
    detail: 'NATS_URL',
  });
  expect(eventsBinding({}).mode).toBe('embedded');
  expect(eventsBinding({ NATS_URL: '  ' }).mode).toBe('embedded');
});

// W18: a Windows state directory is a tagged PATH, read back by stripping the prefix — never
// parsed as a URL, which would split it at the drive colon and mangle the backslashes.
test('an embedded location round-trips a Windows path verbatim, and is never printed raw', () => {
  const dir = 'D:\\a\\my app\\.x\\pgdata';
  const db = embeddedLocation('pglite', dir);
  expect(pgliteDataDir(db)).toBe(dir);
  expect(embeddedLocation('file', 'D:\\a\\.x\\storage').slice('file://'.length)).toBe(
    'D:\\a\\.x\\storage',
  );
  expect(safeUrlLabel(db, 'db')).not.toContain('my app');
});
