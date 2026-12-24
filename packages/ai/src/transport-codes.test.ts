// A host nothing answers from, as Bun's `fetch` really reports it, driven THROUGH the gateway: a real
// `openAiProvider()` there is retried, then a declared fallback model answers. A
// hand-written `{ code }` could name a code no runtime emits (the set once held only
// `ConnectionRefused`, which `fetch` never spells). The call runs in a child: the test preload seals
// this process's network, and `@ultimat3/testing`'s allow is tier 5.
import { describe, expect, test } from 'bun:test';
import { isIdleTimeout } from './transport-codes';

const at = (file: string): string => JSON.stringify(`${import.meta.dir}/${file}`);

const probe = (baseUrl: string): string => `
import { echoProvider } from ${at('echo-provider.ts')};
import { providerGateway } from ${at('gateway.ts')};
import { registerFixtureModels } from ${at('model-fixture.ts')};
import { openAiProvider } from ${at('openai-provider.ts')};
registerFixtureModels();
// A server that takes the request and never answers it.
const silent = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
const baseUrl = ${JSON.stringify(baseUrl)}.replace('SILENT', String(silent.port));
const real = openAiProvider({ baseUrl, models: ['gpt-5.6-sol'], apiKey: 'k' });
// Observes only: every call reaches the real provider, and the SAME error is rethrown.
const codes = [];
const primary = Object.create(real, {
  generate: {
    value: async (request) => {
      try {
        return await real.generate(request);
      } catch (error) {
        codes.push(error?.code ?? null);
        throw error;
      }
    },
  },
  stream: {
    value: (request) => {
      codes.push('stream');
      return real.stream(request);
    },
  },
});
// The real echo provider, its served list narrowed to the fallback model: it otherwise serves every
// registered model, the primary included, and would answer the primary itself.
const fallback = Object.create(echoProvider(), { models: { value: ['claude-opus-5'] } });
const gateway = providerGateway({
  providers: [primary, fallback],
  retry: { attempts: 3, base: 0, max: 0, jitter: 'none' },
  breaker: 'off',
});
const result = await gateway.generate({
  model: 'gpt-5.6-sol',
  fallbackModels: ['claude-opus-5'],
  messages: [{ role: 'user', content: 'ping' }],
  maxTokens: 16,
});
console.log(JSON.stringify({
  codes,
  model: result.model,
  provider: result.provider,
  reasons: (result.fallbacks ?? []).map((fallback) => fallback.reason),
}));
process.exit(0);
`;

async function ask(
  baseUrl: string,
  env: Readonly<Record<string, string>> = {},
): Promise<{ codes: unknown[] }> {
  const child = Bun.spawn([process.execPath, '-e', probe(baseUrl)], {
    env: { ...process.env, ...env },
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 20_000,
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(code, err).toBe(0);
  return JSON.parse(out);
}

const answeredBy = (reason: string) => ({
  model: 'claude-opus-5',
  provider: 'echo',
  reasons: [reason],
});

describe('a real fetch that got no answer reaches the declared fallback model', () => {
  // Port 1 is privileged: refused unless `ip_unprivileged_port_start` is lowered, and then a listener
  // there answers and the test fails loudly rather than passing falsely.
  test('a refused connection, retried first', async () => {
    const seen = await ask('http://127.0.0.1:1/v1');
    // The primary, retried: every attempt reached the real provider and was refused by the socket.
    expect(seen.codes).toEqual(['ECONNREFUSED', 'ECONNREFUSED', 'ECONNREFUSED']);
    expect(seen).toMatchObject(answeredBy('unavailable'));
  });

  // An empty label no resolver can look up: the failure needs no network, and is the one an unknown
  // host gives.
  test('a host that does not resolve, retried first', async () => {
    const seen = await ask('http://primary..invalid/v1');
    expect(seen.codes).toEqual(['ENOTFOUND', 'ENOTFOUND', 'ENOTFOUND']);
    expect(seen).toMatchObject(answeredBy('unavailable'));
  });

  test("a server that never answers, once fetch's own idle timeout ends it: asked once", async () => {
    const seen = await ask('http://127.0.0.1:SILENT/v1', { BUN_CONFIG_HTTP_IDLE_TIMEOUT: '1' });
    // `TimeoutError`, whose `code` is DOMException's 23 and no errno name.
    expect(seen.codes).toEqual([23]);
    expect(seen).toMatchObject(answeredBy('timeout'));
  }, 20_000);
});

test("the caller's own timeout is not the provider's", async () => {
  const timedOut = await new Promise((resolve) => {
    const signal = AbortSignal.timeout(1);
    signal.addEventListener('abort', () => resolve([signal, signal.reason]));
  });
  const [signal, reason] = timedOut as [AbortSignal, unknown];
  expect(isIdleTimeout(reason, signal)).toBe(false);
  expect(isIdleTimeout(reason, undefined)).toBe(true);
  expect(isIdleTimeout(reason, new AbortController().signal)).toBe(true);
  expect(isIdleTimeout(new DOMException('gone', 'AbortError'), undefined)).toBe(false);
  expect(isIdleTimeout({ name: 'TimeoutError' }, undefined)).toBe(false);
  // Read through a prototype nobody can read: a revoked proxy throws at the first look.
  const { proxy: hostile, revoke } = Proxy.revocable(new DOMException('x', 'TimeoutError'), {});
  revoke();
  expect(isIdleTimeout(hostile, undefined)).toBe(false);
});
