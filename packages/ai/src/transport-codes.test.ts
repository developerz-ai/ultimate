// A refused connection, as Bun's `fetch` really reports it, driven THROUGH the gateway: a real
// `openAiProvider()` on a refused port is retried, then a declared fallback model answers. A
// hand-written `{ code }` could name a code no runtime emits (the set once held only
// `ConnectionRefused`, which `fetch` never spells). The call runs in a child: the test preload seals
// this process's network, and `@ultimat3/testing`'s allow is tier 5.
import { expect, test } from 'bun:test';

const at = (file: string): string => JSON.stringify(`${import.meta.dir}/${file}`);

const PROBE = `
import { echoProvider } from ${at('echo-provider.ts')};
import { providerGateway } from ${at('gateway.ts')};
import { registerFixtureModels } from ${at('model-fixture.ts')};
import { openAiProvider } from ${at('openai-provider.ts')};
registerFixtureModels();
// Port 1 is privileged: refused unless \`ip_unprivileged_port_start\` is lowered, and then a listener
// there answers and the test fails loudly rather than passing falsely.
const real = openAiProvider({ baseUrl: 'http://127.0.0.1:1/v1', models: ['gpt-5.6-sol'], apiKey: 'k' });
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
`;

test('a real refused fetch is retried, then the declared fallback model answers', async () => {
  const child = Bun.spawn([process.execPath, '-e', PROBE], {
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
  const seen = JSON.parse(out);
  // The primary, retried: every attempt reached the real provider and was refused by the socket.
  expect(seen.codes).toEqual(['ECONNREFUSED', 'ECONNREFUSED', 'ECONNREFUSED']);
  // Then the declared fallback model answered, the refusal classed as an outage.
  expect(seen).toMatchObject({
    model: 'claude-opus-5',
    provider: 'echo',
    reasons: ['unavailable'],
  });
});
