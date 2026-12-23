// A ref the server refuses is said out loud in development. The accessor answers `failed` either
// way, but a call kept for its effect (the like island's poll) renders no state, so a misspelt name
// or a `live: true` on a read that is not live showed nothing anywhere. A refusal of the READER — a
// policy, a rate limit — is the page's to render and is never logged; a production build logs none.

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { flush, pageHarness, querySid, resetPage } from './hooks-fixture';
import { PROTOCOL_VERSION } from './sync-protocol';
import { useQuery } from './use-query';

const realFetch = globalThis.fetch;
let said: ReturnType<typeof spyOn<Console, 'error'>>;

beforeEach(() => {
  said = spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  said.mockRestore();
  globalThis.fetch = realFetch;
  resetPage();
});

const refuse = (code: string): string => {
  const { socket } = pageHarness();
  socket.open();
  const feed = useQuery({ name: 'orgPosts', live: true }, null);
  const error = { code, cause: 'the node said no', fix: 'x queries list --json' };
  const ref = querySid(socket, 'add');
  socket.deliver({ type: 'ack', v: PROTOCOL_VERSION, ref, lsn: null, error });
  return feed().status;
};

const answer = (status: number, code: string): void => {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ code, cause: 'no', fix: 'x routes' }), {
      status,
    })) as unknown as typeof fetch;
};

describe('useQuery in development', () => {
  test('a live ref the node knows no live query for is logged with the ref and the coded error', () => {
    expect(refuse('X_LIVE_QUERY_UNKNOWN')).toBe('failed');
    expect(said).toHaveBeenCalledTimes(1);
    const [line, error] = said.mock.calls[0] ?? [];
    expect(line).toContain("useQuery({ name: 'orgPosts', live: true })");
    expect(error).toBeUltimateError('X_LIVE_QUERY_UNKNOWN');
  });

  test('a stale input is logged too; a refusal of the reader is not', () => {
    refuse('X_INPUT_INVALID');
    expect(said).toHaveBeenCalledTimes(1);
    refuse('X_FORBIDDEN');
    expect(said).toHaveBeenCalledTimes(1);
  });

  test('an HTTP read of a name no route answers is logged', async () => {
    pageHarness();
    answer(404, 'X_ROUTE_NOT_FOUND');
    const posts = useQuery({ name: 'orgPostz' }, null);
    await flush();
    expect(posts().status).toBe('failed');
    expect(said).toHaveBeenCalledTimes(1);
    expect(said.mock.calls[0]?.[0]).toContain("useQuery({ name: 'orgPostz' })");
  });

  test('a row that is not there is an answer, never a wrong ref', async () => {
    pageHarness();
    answer(404, 'X_NOT_FOUND');
    useQuery({ name: 'postById' }, null);
    await flush();
    expect(said).not.toHaveBeenCalled();
  });
});

describe('useQuery in a production bundle', () => {
  const build = async (mode: string): Promise<string> => {
    const built = await Bun.build({
      entrypoints: [`${import.meta.dir}/use-query.ts`],
      target: 'browser',
      minify: true,
      define: { 'process.env.NODE_ENV': JSON.stringify(mode) },
    });
    return (await built.outputs[0]?.text()) ?? '';
  };

  test('carries none of it, and a development one does', async () => {
    expect(await build('development')).toContain('shows no row');
    const shipped = await build('production');
    expect(shipped).toContain('subscribeLive');
    expect(shipped).not.toContain('shows no row');
    expect(shipped).not.toContain('X_LIVE_QUERY_UNKNOWN');
  });
});
