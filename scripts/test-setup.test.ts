// The framework repository's own preload puts the jobs event bus back before every test, as an
// app's does: nothing here installs the reset, so only `test-setup.ts` can make the second test
// see an empty bus.

import { describe, expect, test } from 'bun:test';
// why: Bun exposes no temp-directory or recursive-remove API; Bun.file/write cannot make or rmdir a tree.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun ships no os.tmpdir equivalent.
import { tmpdir } from 'node:os';
// why: Bun has no path joiner; Object.keys(Bun) has no join.
import { join } from 'node:path';
import { eventBus, publishEvent } from '@ultimat3/jobs';
import {
  DEFAULT_PORT_OFFSET,
  GATE_ENV_FILE,
  GATE_OVERRIDE_FILE,
  prepareGateServices,
  TEST_COMPOSE_FILE,
} from './lib/gate-services-env';
import { repoRoot } from './lib/run';
import { TEST_SERVICES_ENV } from './lib/test-services-hint';

const fixture = async (files: Record<string, string> = {}): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'ultimate-setup-fixture-'));
  await Bun.write(
    join(root, TEST_COMPOSE_FILE),
    "services:\n  postgres:\n    ports: ['127.0.0.1:15432:5432']\n  redis:\n    ports: ['127.0.0.1:16379:6379']\n",
  );
  await Bun.write(
    join(root, TEST_SERVICES_ENV),
    'TEST_DATABASE_URL=postgres://u:p@127.0.0.1:15432/db\nTEST_REDIS_URL=redis://127.0.0.1:16379\n',
  );
  for (const [path, content] of Object.entries(files)) await Bun.write(join(root, path), content);
  return root;
};

const withFixture = async (
  files: Record<string, string>,
  run: (root: string) => Promise<void>,
): Promise<void> => {
  const root = await fixture(files);
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const probeOf =
  (busy: readonly number[]): ((port: number) => Promise<boolean>) =>
  async (port) =>
    busy.includes(port);

describe('setup generates the shared-box gate files without changing idle output', () => {
  test('generation runs after the live-suite hint and before the final report', async () => {
    const source = await Bun.file(join(repoRoot(), 'scripts/setup.ts')).text();
    const generate = source.indexOf('prepareGateServices(');
    expect(generate).toBeGreaterThan(0);
    expect(generate).toBeGreaterThan(source.indexOf('liveSuiteLines('));
    expect(generate).toBeLessThan(source.indexOf('report('));
    expect(source).toContain("gate.kind === 'wrote'");
    expect(source).toContain("gate.kind === 'refused'");
  });

  test('an idle box produces existing output and writes neither ignored file', async () => {
    await withFixture({}, async (root) => {
      const decision = await prepareGateServices({ root, write: true, probe: probeOf([]) });
      expect(decision).toEqual({ kind: 'default' });
      expect(await Bun.file(join(root, GATE_ENV_FILE)).exists()).toBe(false);
      expect(await Bun.file(join(root, GATE_OVERRIDE_FILE)).exists()).toBe(false);
    });
  });

  test('occupied normal port writes both gitignored files with shifted content (offset +20000)', async () => {
    await withFixture({}, async (root) => {
      const decision = await prepareGateServices({ root, write: true, probe: probeOf([15432]) });
      expect(decision).toEqual({ kind: 'wrote', offset: DEFAULT_PORT_OFFSET });

      const overrideContent = await Bun.file(join(root, GATE_OVERRIDE_FILE)).text();
      expect(overrideContent).toContain('127.0.0.1:35432:5432'); // 15432 + 20000
      expect(overrideContent).toContain('127.0.0.1:36379:6379'); // 16379 + 20000

      const envContent = await Bun.file(join(root, GATE_ENV_FILE)).text();
      expect(envContent).toContain('127.0.0.1:35432');
      expect(envContent).toContain('127.0.0.1:36379');
    });
  });
});

describe('the repo preload resets the event bus per test', () => {
  test('a test publishes an answer under a shared name', async () => {
    await publishEvent('preload.answered', { answer: 'yes' }, { correlationKey: 'run-1' });
    expect(await eventBus().list('preload.answered')).toHaveLength(1);
  });

  test('the next test sees none of it', async () => {
    expect(await eventBus().list('preload.answered')).toEqual([]);
  });
});
