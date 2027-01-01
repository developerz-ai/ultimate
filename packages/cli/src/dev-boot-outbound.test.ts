// `outbound.proxy` in `app.config.ts` is installed by `x dev` as the container installs it
// (`serve-boot-outbound.test.ts`): before the app's own modules load, for every `outbound()` call
// that names no proxy, and gone once the boot stopped or failed.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises'; // why: Bun has no recursive remove, only a per-file delete.
// why: Bun exposes no path-join primitive; Bun.write takes one already joined.
import { join } from 'node:path';
import { resetLifecycle, teeLogLines } from '@ultimat3/core';
import type { OutboundFetch, OutboundInit } from '@ultimat3/core/outbound';
import { ambientProxyFor, outbound } from '@ultimat3/core/outbound';
import { startDev } from './cmd-dev';
import { resetRegistries } from './cmd-dev-fixture';
import { processRoot } from './process-root-fixture';

const ROOT = processRoot(join(import.meta.dir, '..', '.dev-boot-outbound-fixture'));
const TIMEOUT_MS = 120_000;
const PROXY = 'http://user:s3cret@egress.internal:3128';
const TARGET = 'https://api.push.test/3/device';

/** The proxy one named call to `url` was handed, through a transport that records it. */
async function proxyOf(url: string): Promise<OutboundInit['proxy']> {
  const seen: OutboundInit[] = [];
  const fetch: OutboundFetch = (_target, init) => {
    seen.push(init);
    return Promise.resolve(new Response('ok'));
  };
  await outbound({ url, vendor: 'apns', dial: 'named', deadlineMs: 5_000 }, { fetch });
  return seen[0]?.proxy;
}

/** A runtime's first lines: the proxy in force while its module loads. */
const SEEN =
  "import { ambientProxyFor } from '@ultimat3/core/outbound';\n" +
  `globalThis.devEgressSeen = ambientProxyFor('${TARGET}');\n`;

/** An app in a folder no run had, since a module is loaded once; `runtime` is its `runtime.ts`. */
async function app(kind: string, runtime: string): Promise<string> {
  const name = `${kind}-${crypto.randomUUID()}`;
  const root = join(ROOT, name);
  await Bun.write(join(root, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
  await Bun.write(
    join(root, 'app.config.ts'),
    "import { defineConfig } from '@ultimat3/core';\n" +
      'export const config = defineConfig({\n' +
      `  name: '${name}',\n` +
      `  outbound: { proxy: '${PROXY}', direct: ['vault.internal'] },\n` +
      '});\n',
  );
  await Bun.write(join(root, 'apps/web/runtime.ts'), runtime);
  return root;
}

const boot = (root: string) =>
  startDev({ root, port: 0, env: { METRICS_PORT: '0', BUILD_ID: 'b-1' }, roles: ['worker'] });

beforeAll(async () => {
  await rm(ROOT, { recursive: true, force: true });
  resetRegistries();
});

afterAll(async () => {
  await rm(ROOT, { recursive: true, force: true });
  resetRegistries();
  resetLifecycle();
});

describe('unit · x dev installs the app-wide egress proxy', () => {
  test(
    'declared, the app sends through it from its first module on; stopped, it is gone',
    async () => {
      const root = await app('egress', `${SEEN}export const runtime = {};\n`);
      const lines: string[] = [];
      const untee = teeLogLines((line) => lines.push(line));
      const server = await boot(root).finally(untee);
      try {
        expect(Reflect.get(globalThis, 'devEgressSeen')).toBe(PROXY);
        expect(await proxyOf(TARGET)).toEqual({ url: `${PROXY}/` });
        expect(await proxyOf('http://vault.internal/v1/kv')).toBeUndefined();
        const said = lines.filter((line) => line.includes('"msg":"ultimate outbound proxy"'));
        expect(said).toHaveLength(1);
        expect(said[0]).toContain('egress.internal:3128');
        expect(lines.join('\n')).not.toContain('s3cret');
      } finally {
        Reflect.deleteProperty(globalThis, 'devEgressSeen');
        await server.stop();
      }
      expect(await proxyOf(TARGET)).toBeUndefined();
    },
    TIMEOUT_MS,
  );

  test(
    'a boot that fails leaves none behind',
    async () => {
      const root = await app(
        'broken',
        `${SEEN}throw new TypeError('the runtime does not load');\n`,
      );
      try {
        const failed = await boot(root).then(
          () => expect.unreachable('an app runtime that throws refuses the boot'),
          (error: unknown) => error,
        );
        expect(String(failed)).toContain('runtime');
        // It was installed when the runtime threw, so what is gone is what this boot put there.
        expect(Reflect.get(globalThis, 'devEgressSeen')).toBe(PROXY);
        expect(ambientProxyFor(TARGET)).toBeUndefined();
      } finally {
        Reflect.deleteProperty(globalThis, 'devEgressSeen');
      }
    },
    TIMEOUT_MS,
  );
});
