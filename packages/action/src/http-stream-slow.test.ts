// A client that stops reading a streamed action. The handler has to stop with it: it went on at full
// speed, and every chunk it made stood in this process's memory, half a gigabyte in six seconds for one
// client. The last case is a real socket; the others hold the body and read when they say so.

import { afterEach, describe, expect, test } from 'bun:test';
import { ctxOf, resetLifecycle, runWithContext, userActor } from '@ultimat3/core';
import { defineHttpConfig, httpServer } from '@ultimat3/http';
import { allow } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import { action } from './action';
import { until } from './form-harness-fixture';
import { toRoute } from './http';
import { STREAM_BUFFER_BYTES, streamAnswer } from './http-stream';

const PAGE = 'x'.repeat(8 * 1024);
/** What may be made ahead of a reader: the buffer's worth, and the one chunk that filled it. */
const AHEAD = Math.ceil(STREAM_BUFFER_BYTES / PAGE.length) + 1;

/** Long enough for a handler that nothing holds to have made thousands. */
const turns = async (count = 200): Promise<void> => {
  for (let turn = 0; turn < count; turn += 1) await new Promise((done) => setImmediate(done));
};

/** An action that yields pages until it is told to stop, and says how far it got. */
const endless = (most: number, text = PAGE) => {
  const seen = { made: 0, ended: false, aborted: false };
  const target = action({
    input: t.object({ n: t.number }),
    output: t.object({ total: t.number }),
    stream: t.object({ text: t.string }),
    policy: allow('words:say'),
    async *handle({ ctx }) {
      try {
        while (seen.made < most && !ctx.signal.aborted) {
          seen.made += 1;
          yield { text };
        }
        return { total: seen.made };
      } finally {
        seen.ended = true;
        seen.aborted = ctx.signal.aborted;
      }
    },
  }).named('sayWords');
  const server = httpServer({
    routes: [toRoute(target)],
    config: defineHttpConfig({ rateLimit: { scope: 'process' }, port: 0, hostname: '127.0.0.1' }),
    hooks: { authenticate: () => userActor({ id: 'u1' }) },
  });
  return { seen, server };
};

const open = async (server: ReturnType<typeof endless>['server']) => {
  const response = await server.fetch(
    new Request('http://dev.test/api/words/say', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://dev.test',
        accept: 'text/event-stream',
      },
      body: JSON.stringify({ n: 1 }),
    }),
  );
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toStartWith('text/event-stream');
  const reader = response.body?.getReader();
  if (reader === undefined) return expect.unreachable('a streamed answer has a body');
  return reader;
};

describe('a client that stops reading a streamed action', () => {
  test('stops the handler, a buffer ahead of it, and each read lets it go on', async () => {
    const { seen, server } = endless(100_000);
    const reader = await open(server);
    await turns();
    expect(seen.made).toBeLessThanOrEqual(AHEAD);
    const held = seen.made;
    await turns();
    expect(seen.made).toBe(held);
    for (let read = 0; read < 50; read += 1) expect((await reader.read()).done).toBe(false);
    await turns();
    expect(seen.made).toBeGreaterThanOrEqual(50);
    expect(seen.made).toBeLessThanOrEqual(50 + AHEAD);
    await reader.cancel();
  });

  test('gets every chunk, in order, when it reads on', async () => {
    const { seen, server } = endless(300);
    const reader = await open(server);
    await turns();
    let text = '';
    const decoder = new TextDecoder();
    for (let step = await reader.read(); !step.done; step = await reader.read()) {
      text += decoder.decode(step.value, { stream: true });
    }
    expect(text.split('event: chunk\n')).toHaveLength(301);
    expect(text).toEndWith('event: done\ndata: {"total":300}\n\n');
    expect(seen.ended).toBe(true);
  });

  test('and leaves: the held handler is told, and lets go of what it holds', async () => {
    const { seen, server } = endless(100_000);
    const reader = await open(server);
    await turns();
    expect(seen.ended).toBe(false);
    await reader.cancel();
    await turns(20);
    expect(seen).toMatchObject({ ended: true, aborted: true });
  });

  test('an answer that fits the buffer is finished with nobody reading, as it was', async () => {
    const { seen, server } = endless(5, 'short');
    await open(server);
    await turns();
    expect(seen).toMatchObject({ made: 5, ended: true, aborted: false });
  });
});

describe('the stream around a handler that is held', () => {
  const direct = <T>(fn: () => Promise<T>): Promise<T> =>
    runWithContext(ctxOf({ actor: userActor({ id: 'u1' }) }), fn);

  test('a keep-alive is for a line gone quiet: none is queued behind what nobody read', async () => {
    const ended = Promise.withResolvers<void>();
    // A line that IS quiet, on the same interval: what it is sent says how often both have fired.
    const quiet = await direct(() =>
      streamAnswer(
        {},
        async (sink) => {
          sink.start();
          await ended.promise;
        },
        1,
      ),
    );
    const response = await direct(() =>
      streamAnswer(
        {},
        async (sink) => {
          sink.start();
          await sink.push({ text: 'first' });
          await ended.promise;
          return { total: 1 };
        },
        1,
      ),
    );
    const line = quiet.body?.getReader();
    for (let beat = 0; beat < 20; beat += 1) {
      expect(new TextDecoder().decode((await line?.read())?.value)).toBe(': keep-alive\n\n');
    }
    ended.resolve();
    const text = await response.text();
    expect(text.split(': keep-alive')).toHaveLength(1);
    expect(text).toContain('"first"');
  });

  test('a run that ends while its handler is held lets the handler end too', async () => {
    const held = Promise.withResolvers<void>();
    const response = await direct(() =>
      streamAnswer({}, async (sink) => {
        sink.start();
        // What a run ceiling does: the invocation is over, the generator still waits in its push.
        void Promise.resolve(sink.push({ text: 'x'.repeat(STREAM_BUFFER_BYTES) })).then(
          held.resolve,
        );
        await Promise.resolve();
        return { total: 0 };
      }),
    );
    await held.promise;
    expect(response.status).toBe(200);
  });
});

describe('over a real socket', () => {
  let stopServer: (() => Promise<void>) | undefined;
  let closeClient: (() => void) | undefined;
  afterEach(async () => {
    try {
      closeClient?.();
    } finally {
      try {
        await stopServer?.();
      } finally {
        closeClient = undefined;
        stopServer = undefined;
        // Stopping a listener drains the process, not just this handle.
        resetLifecycle();
      }
    }
  });

  test('a paused client holds the handler to what the two sockets take; reading frees it', async () => {
    const { seen, server } = endless(100_000);
    const started = server.start();
    stopServer = () => started.stop();
    const { port, host } = new URL(started.url());
    const socket = await Bun.connect({
      hostname: '127.0.0.1',
      port: Number(port),
      socket: { open: (opened) => void opened.pause(), data: () => undefined },
    });
    closeClient = () => void socket.terminate();
    const body = JSON.stringify({ n: 1 });
    socket.write(
      `POST /api/words/say HTTP/1.1\r\nhost: ${host}\r\norigin: http://${host}\r\n` +
        'accept: text/event-stream\r\ncontent-type: application/json\r\n' +
        `content-length: ${body.length}\r\n\r\n${body}`,
    );
    await until(() => seen.made > 0);
    // Loopback takes a few megabytes; then nothing moves until somebody reads.
    let before = -1;
    while (before !== seen.made) {
      before = seen.made;
      // real-clock: how much two sockets take before they stop is the kernel's, and it says nothing.
      await Bun.sleep(150);
    }
    expect(seen.made).toBeLessThan(100_000);
    expect(seen.made * PAGE.length).toBeLessThan(32 * 1024 * 1024);
    socket.resume();
    await until(() => seen.made >= before + 1_000);
    socket.terminate();
    closeClient = undefined;
    await until(() => seen.ended);
    expect(seen.aborted).toBe(true);
  });
});
