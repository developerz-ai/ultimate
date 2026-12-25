// The docs site carries the test stack `x new` writes, byte for byte: a copy no check reads drifts
// from its siblings with no red gate (the 2026-11-07 tuning wrote the same settings into three
// stacks and pinned two). Regenerated from the template, never edited by hand. The framework's own
// stack is another file by design; what every test Postgres needs is compared across the two.

import { describe, expect, setDefaultTimeout, test } from 'bun:test';
// why: Bun ships no path join.
import { join } from 'node:path';
import { names } from '../packages/cli/src/templates/naming';
import {
  TEST_COMPOSE_PATH,
  testServicesFiles,
} from '../packages/cli/src/templates/scaffold-test-services';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './lib/run';

setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

const APP = 'dummy/docs-site';

/** The test stack `x new` writes for an app of that name. */
const scaffolded = (name: string): string => {
  const generated = testServicesFiles(names(name)).find((file) => file.path === TEST_COMPOSE_PATH);
  expect(generated).toBeDefined();
  return typeof generated?.contents === 'string'
    ? generated.contents
    : new TextDecoder().decode(generated?.contents);
};

describe('unit · a tracked app carries the scaffold test stack unchanged', () => {
  test(`${APP}/${TEST_COMPOSE_PATH} is what x new writes for it`, async () => {
    const pkg: unknown = await Bun.file(join(repoRoot(), APP, 'package.json')).json();
    const name =
      typeof pkg === 'object' && pkg !== null && 'name' in pkg && typeof pkg.name === 'string'
        ? pkg.name
        : '';
    expect(name).not.toBe('');
    const have = await Bun.file(join(repoRoot(), APP, TEST_COMPOSE_PATH)).text();
    expect(have, `regenerate ${APP}/${TEST_COMPOSE_PATH} from scaffold-test-services.ts`).toBe(
      scaffolded(name),
    );
  });
});

/** Each Postgres of a stack with its shared memory, by the image it runs. */
const sharedMemory = (compose: string): Readonly<Record<string, unknown>> => {
  const { services = {} } = Bun.YAML.parse(compose) as {
    services?: Record<string, { image?: string; shm_size?: unknown }>;
  };
  return Object.fromEntries(
    Object.entries(services)
      .filter(([, service]) => /^(?:postgres|pgvector\/pgvector):/.test(service.image ?? ''))
      .map(([name, service]) => [name, service.shm_size]),
  );
};

// Postgres keeps its statistics per database in /dev/shm, and Docker gives a container 64 MB: at
// about 400 test databases every new connection was refused with 53100 (#1886).
describe('unit · every test Postgres has the shared memory many databases need', () => {
  test("the stack x new writes and the framework's own set the same size", async () => {
    const own = await Bun.file(join(repoRoot(), TEST_COMPOSE_PATH)).text();
    expect(sharedMemory(scaffolded('shop'))).toEqual({ postgres: '256mb' });
    expect(sharedMemory(own)).toEqual({
      postgres: '256mb',
      'postgres-standby': '256mb',
      'postgres-tls': '256mb',
    });
  });
});
