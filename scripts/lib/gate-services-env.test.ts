// The shared-box gate port contract: shifted inputs must match remote verification, an idle box
// must be untouched, and both refusal paths must name X_GATE_SERVICES_UNAVAILABLE with a real fix.

import { describe, expect, test } from 'bun:test';
// why: Bun exposes no temp-directory or recursive-remove API; Bun.file/write cannot make or rmdir a tree.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun ships no os.tmpdir equivalent.
import { tmpdir } from 'node:os';
// why: Bun has no path joiner; Object.keys(Bun) has no join.
import { join } from 'node:path';
import {
  DEFAULT_PORT_OFFSET as REMOTE_OFFSET,
  shiftedEnv as remoteShiftedEnv,
  shiftedPortsOverride as remoteShiftedPortsOverride,
} from '../remote-verify';
import {
  DEFAULT_PORT_OFFSET,
  GATE_ENV_FILE,
  GATE_OVERRIDE_FILE,
  highestPublishedPort,
  type PortProbe,
  prepareGateServices,
  publishedHostPorts,
  requiredOffset,
  shiftedEnv,
  shiftedPortsOverride,
  TEST_COMPOSE_FILE,
  urlPorts,
} from './gate-services-env';
import { TEST_SERVICES_ENV } from './test-services-hint';

const compose =
  "services:\n  postgres:\n    ports: ['127.0.0.1:15432:5432']\n  redis:\n    ports: ['127.0.0.1:16379:6379']\n";
const env =
  'TEST_DATABASE_URL=postgres://u:p@127.0.0.1:15432/db\nTEST_REDIS_URL=redis://127.0.0.1:16379\n';

const fixture = async (files: Record<string, string> = {}): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), 'ultimate-gate-fixture-'));
  await Bun.write(join(root, TEST_COMPOSE_FILE), compose);
  await Bun.write(join(root, TEST_SERVICES_ENV), env);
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
  (busy: readonly number[]): PortProbe =>
  async (port) =>
    busy.includes(port);

describe('gate service port shifting', () => {
  test('shifting agrees with remote verification, its one source of truth', () => {
    expect(DEFAULT_PORT_OFFSET).toBe(REMOTE_OFFSET);
    expect(shiftedPortsOverride(compose, DEFAULT_PORT_OFFSET)).toBe(
      remoteShiftedPortsOverride(compose, DEFAULT_PORT_OFFSET),
    );
    expect(shiftedEnv(env, DEFAULT_PORT_OFFSET)).toBe(remoteShiftedEnv(env, DEFAULT_PORT_OFFSET));
  });

  test('hosts and URLs agree on the ports that move', () => {
    expect(publishedHostPorts(compose, env)).toEqual([15432, 16379]);
    expect(urlPorts(shiftedEnv(env, DEFAULT_PORT_OFFSET))).toEqual([35432, 36379]);
  });

  test('an offset cannot push a published port past 65535', async () => {
    expect(highestPublishedPort(compose)).toBe(16379);
    // A compose file whose highest host port is already 65535 has no legal offset at all.
    expect(
      await requiredOffset({ ports: [65535], highestPort: 65535, probe: probeOf([65535]) }),
    ).toBe(1);
    // Every legal offset of a port near the ceiling is taken: the picker runs out and reports past it.
    const high = 65_000;
    expect(
      await requiredOffset({
        ports: [high],
        highestPort: high,
        probe: async (port) => port === high || port >= 20_000,
      }),
    ).toBe(65_535 - high + 1);
  });

  test('an idle box chooses no offset and writes neither file', async () => {
    await withFixture({}, async (root) => {
      const decision = await prepareGateServices({ root, write: true, probe: probeOf([]) });
      expect(decision).toEqual({ kind: 'default' });
      expect(await Bun.file(join(root, GATE_ENV_FILE)).exists()).toBe(false);
      expect(await Bun.file(join(root, GATE_OVERRIDE_FILE)).exists()).toBe(false);
    });
  });

  test('an occupied port generates both ignored files from the committed ones', async () => {
    await withFixture({}, async (root) => {
      const decision = await prepareGateServices({ root, write: true, probe: probeOf([15432]) });
      expect(decision).toEqual({ kind: 'wrote', offset: DEFAULT_PORT_OFFSET });
      expect(await Bun.file(join(root, GATE_OVERRIDE_FILE)).text()).toBe(
        shiftedPortsOverride(compose, DEFAULT_PORT_OFFSET),
      );
      expect(await Bun.file(join(root, GATE_ENV_FILE)).text()).toBe(
        shiftedEnv(env, DEFAULT_PORT_OFFSET),
      );
    });
  });
});

describe('verify refuses an unavailable gate stack', () => {
  test('a missing override stops before any service starts', async () => {
    await withFixture({}, async (root) => {
      const decision = await prepareGateServices({ root, write: false, probe: probeOf([15432]) });
      expect(decision.kind).toBe('refused');
      if (decision.kind !== 'refused') expect.unreachable('expected a refusal');
      expect(decision.finding.code).toBe('X_GATE_SERVICES_UNAVAILABLE');
      expect(decision.finding.cause).toContain(GATE_OVERRIDE_FILE);
      expect(decision.finding.fix).toContain('bun run setup');
      expect(await Bun.file(join(root, GATE_OVERRIDE_FILE)).exists()).toBe(false);
    });
  });

  test('an occupied shifted port stops even with both files present', async () => {
    await withFixture(
      {
        [GATE_OVERRIDE_FILE]: shiftedPortsOverride(compose, DEFAULT_PORT_OFFSET),
        [GATE_ENV_FILE]: shiftedEnv(env, DEFAULT_PORT_OFFSET),
      },
      async (root) => {
        const decision = await prepareGateServices({
          root,
          write: false,
          probe: probeOf([15432, 35432]),
        });
        expect(decision.kind).toBe('refused');
        if (decision.kind !== 'refused') expect.unreachable('expected a refusal');
        expect(decision.finding.code).toBe('X_GATE_SERVICES_UNAVAILABLE');
        expect(decision.finding.cause).toContain('35432');
        expect(decision.finding.fix).toContain('bun run setup');
      },
    );
  });

  test('a free shifted stack is accepted', async () => {
    await withFixture(
      {
        [GATE_OVERRIDE_FILE]: shiftedPortsOverride(compose, DEFAULT_PORT_OFFSET),
        [GATE_ENV_FILE]: shiftedEnv(env, DEFAULT_PORT_OFFSET),
      },
      async (root) => {
        const decision = await prepareGateServices({ root, write: false, probe: probeOf([15432]) });
        expect(decision).toEqual({ kind: 'wrote', offset: DEFAULT_PORT_OFFSET });
      },
    );
  });
});
