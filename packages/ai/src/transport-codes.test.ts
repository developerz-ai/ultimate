// The transport codes the gateway classifies are the ones Bun's `fetch` really throws: a refused
// connection off a real socket, never a hand-written `{ code }` naming a code no runtime emits (the
// set once held only `ConnectionRefused`, which `fetch` never spells). The dial runs in a child:
// the test preload seals this process's network, and `@ultimat3/testing`'s allow is tier 5.
import { expect, test } from 'bun:test';

const PROBE = `
import { isRetryable } from ${JSON.stringify(`${import.meta.dir}/gateway-providers.ts`)};
import { transportFallbackClass } from ${JSON.stringify(`${import.meta.dir}/model-fallback.ts`)};
const server = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
const port = server.port;
server.stop(true);
let thrown;
try {
  await fetch('http://127.0.0.1:' + port + '/', { signal: AbortSignal.timeout(5000) });
} catch (error) {
  thrown = error;
}
console.log(JSON.stringify({
  code: thrown?.code ?? null,
  retryable: isRetryable(thrown),
  fallback: transportFallbackClass(thrown) ?? null,
}));
`;

test('a real refused fetch is retried, and is the class a fallback model is tried on', async () => {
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
  expect(JSON.parse(out)).toEqual({
    code: 'ECONNREFUSED',
    retryable: true,
    fallback: 'unavailable',
  });
});
