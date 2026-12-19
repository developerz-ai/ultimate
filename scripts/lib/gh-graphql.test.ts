// The shared GraphQL paging: every page followed in order, a page claiming more with no cursor
// refused, a missing connection refused, and the page cap ending a cursor that never does.

import { describe, expect, test } from 'bun:test';
import type { Gh, Paging } from './gh-graphql';
import { ghJson, ghRepo, MAX_PAGES, PAGE, pagesAfter } from './gh-graphql';
import type { RunResult } from './run';
import { ScriptError } from './script-error';

const fail = (cause: string): ScriptError =>
  new ScriptError({ code: 'X_TEST_GH', cause, fix: 'gh auth status' });

const threads: Paging = {
  at: ['data', 'pr', 'threads'],
  direction: 'forward',
  what: 'threads',
  subject: '#7',
  fail,
};
const reviews: Paging = { ...threads, at: ['data', 'pr', 'reviews'], direction: 'backward' };

const forward = (nodes: readonly string[], endCursor?: string) => ({
  data: {
    pr: {
      threads: { pageInfo: { hasNextPage: endCursor !== undefined, endCursor }, nodes },
    },
  },
});
const backward = (nodes: readonly string[], startCursor?: string) => ({
  data: {
    pr: {
      reviews: { pageInfo: { hasPreviousPage: startCursor !== undefined, startCursor }, nodes },
    },
  },
});

const ran = (output: string, code = 0): RunResult => ({
  command: [],
  code,
  ok: code === 0,
  output,
  durationMs: 1,
  timedOut: false,
});

describe('pagesAfter', () => {
  test('follows every page forward, each by the cursor the page before named', async () => {
    const asked: string[] = [];
    const later: Readonly<Record<string, unknown>> = {
      c1: forward(['b'], 'c2'),
      c2: forward(['c']),
    };
    const pages = await pagesAfter(forward(['a'], 'c1'), threads, async (cursor) => {
      asked.push(cursor);
      return later[cursor];
    });
    expect(asked).toEqual(['c1', 'c2']);
    expect(pages).toEqual([['b'], ['c']]);
  });

  test('reads backwards by hasPreviousPage and startCursor', async () => {
    const asked: string[] = [];
    const pages = await pagesAfter(backward(['new'], 's1'), reviews, async (cursor) => {
      asked.push(cursor);
      return backward(['old']);
    });
    expect(asked).toEqual(['s1']);
    expect(pages).toEqual([['old']]);
  });

  test('a last page asks for nothing more', async () => {
    const pages = await pagesAfter(forward(['a']), threads, () =>
      expect.unreachable('a last page fetched another'),
    );
    expect(pages).toEqual([]);
  });

  test('a page that says more exist and names no cursor is refused, never judged short', async () => {
    const cursorless = {
      data: { pr: { threads: { pageInfo: { hasNextPage: true }, nodes: [] } } },
    };
    await expect(
      pagesAfter(cursorless, threads, () => expect.unreachable('fetched')),
    ).rejects.toThrow(
      expect.objectContaining({
        code: 'X_TEST_GH',
        cause: expect.stringContaining('names no cursor'),
      }),
    );
    // A later page, too: the refusal is per page, not only the first.
    await expect(pagesAfter(forward(['a'], 'c1'), threads, async () => cursorless)).rejects.toThrow(
      expect.objectContaining({ cause: expect.stringContaining('names no cursor') }),
    );
  });

  test('a page with no connection at all is refused, never read as empty', async () => {
    await expect(
      pagesAfter(forward(['a'], 'c1'), threads, async () => ({ data: { pr: null } })),
    ).rejects.toThrow(expect.objectContaining({ cause: expect.stringContaining('no threads') }));
  });

  test('a cursor that never ends stops at the page cap, the first page counted', async () => {
    let reads = 0;
    await expect(
      pagesAfter(forward([], 'again'), threads, async () => {
        reads += 1;
        return forward([], 'again');
      }),
    ).rejects.toThrow(
      expect.objectContaining({
        code: 'X_TEST_GH',
        cause: `#7 has more than ${String(MAX_PAGES * PAGE)} threads — judge it by hand`,
      }),
    );
    expect(reads).toBe(MAX_PAGES - 1);
  });

  test('exactly the cap is read whole', async () => {
    let reads = 0;
    const pages = await pagesAfter(forward([], 'c'), threads, async () => {
      reads += 1;
      return forward([String(reads)], reads < MAX_PAGES - 1 ? 'c' : undefined);
    });
    expect(pages).toHaveLength(MAX_PAGES - 1);
  });
});

describe('ghJson and ghRepo', () => {
  test('a failed or non-JSON answer is the caller error, never an empty read', async () => {
    const failed: Gh = async () => ran('HTTP 401', 1);
    await expect(ghJson(failed, ['api'], fail)).rejects.toThrow(
      expect.objectContaining({ code: 'X_TEST_GH', cause: expect.stringContaining('exited 1') }),
    );
    const prose: Gh = async () => ran('not json');
    await expect(ghJson(prose, ['api'], fail)).rejects.toThrow(
      expect.objectContaining({ cause: expect.stringContaining('not JSON') }),
    );
  });

  test('the JSON line is found past stderr noise', async () => {
    const noisy: Gh = async () => ran('{"nameWithOwner":"acme/app"}\nwarning: slow');
    expect(await ghRepo(noisy, fail)).toEqual({ owner: 'acme', name: 'app' });
  });

  test('an answer naming no owner/name is refused', async () => {
    for (const repo of ['', 'acme', 'acme/']) {
      const gh: Gh = async () => ran(JSON.stringify({ nameWithOwner: repo }));
      await expect(ghRepo(gh, fail)).rejects.toThrow(
        expect.objectContaining({ cause: expect.stringContaining('named no repository') }),
      );
    }
  });
});
