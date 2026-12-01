// The probe's bound and the sampler's defaults: a server that never answers is `null` within the
// bound rather than a hang, and a sampler built with no clock or sleep of its own still samples on
// the wall clock, each sample timed from its `zero`.

import { describe, expect, test } from 'bun:test';
import { probeAnswer, probeStatus, sampleStatus } from './drill-probe';

describe('probeStatus', () => {
  test('a server that accepts and never answers is null once the bound passes', async () => {
    const parked = Promise.withResolvers<Response>();
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => parked.promise });
    try {
      const started = performance.now();
      expect(await probeStatus(`http://127.0.0.1:${String(server.port)}/readyz`, 50)).toBeNull();
      expect(performance.now() - started).toBeLessThan(5_000);
    } finally {
      parked.resolve(new Response(null, { status: 200 }));
      server.stop(true);
    }
  });
});

describe('probeAnswer', () => {
  test('reads the status and the body, which a /readyz report names its checks in', async () => {
    const body = JSON.stringify({ ready: false, checks: { replicator: 'down' } });
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => new Response(body, { status: 503 }),
    });
    try {
      expect(await probeAnswer(`http://127.0.0.1:${String(server.port)}/readyz`, 1_000)).toEqual({
        status: 503,
        body,
      });
    } finally {
      server.stop(true);
    }
  });

  test('a runaway body is cut, never read whole', async () => {
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => new Response('x'.repeat(200_000)),
    });
    try {
      const read = await probeAnswer(`http://127.0.0.1:${String(server.port)}/`, 1_000);
      expect(read.status).toBe(200);
      expect(read.body.length).toBe(2_000);
    } finally {
      server.stop(true);
    }
  });

  test('nothing listening, or nothing answering within the bound, is a null status', async () => {
    const parked = Promise.withResolvers<Response>();
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => parked.promise });
    const port = server.port;
    try {
      expect(await probeAnswer(`http://127.0.0.1:${String(port)}/readyz`, 50)).toEqual({
        status: null,
        body: '',
      });
    } finally {
      parked.resolve(new Response(null, { status: 200 }));
      server.stop(true);
    }
    expect(await probeAnswer(`http://127.0.0.1:${String(port)}/readyz`, 1_000)).toEqual({
      status: null,
      body: '',
    });
  });
});

describe('sampleStatus', () => {
  test('with no clock or sleep given, samples on the wall clock from zero', async () => {
    const answers = [503, 200];
    let probes = 0;
    const zero = performance.now();
    const sampler = sampleStatus({
      url: 'http://unused',
      everyMs: 1,
      boundMs: 1,
      zero,
      probe: async () => {
        probes += 1;
        return answers[Math.min(probes, answers.length) - 1] ?? null;
      },
    });
    while (probes < 3) await new Promise((resolve) => setImmediate(resolve));
    const samples = await sampler.stop();
    expect(samples.length).toBeGreaterThanOrEqual(3);
    expect(samples.slice(0, 3).map((sample) => sample.status)).toEqual([503, 200, 200]);
    for (const sample of samples) {
      expect(sample.atMs).toBeGreaterThanOrEqual(0);
      expect(sample.atMs).toBeLessThan(60_000);
    }
  });
});
