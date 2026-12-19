// `scripts/pr-threads.ts`: the area split, the verdict TSV contract, and both ends of a sweep over
// a recording `gh` — so no test reaches GitHub, and a sweep's every call is asserted.

import { afterAll, describe, expect, test } from 'bun:test';
import { tempTrees } from '../packages/testing/src/temp-tree';
import type { RunResult } from './lib/run';
import type { Gh } from './pr-threads';
import { dump, openThreads, REPLY_MUTATION, RESOLVE_MUTATION, resolve } from './pr-threads';
import { areaMarkdown, areaOf, OTHER_AREA, parseVerdicts, replyBody } from './pr-threads-plan';

const trees = tempTrees();
afterAll(() => trees.dispose());

const ran = (output: string, code = 0): RunResult => ({
  command: [],
  code,
  ok: code === 0,
  output,
  durationMs: 1,
  timedOut: false,
});

const node = (id: string, path: string, isResolved = false) => ({
  id,
  isResolved,
  path,
  line: 7,
  comments: { nodes: [{ body: `finding ${id}`, author: { login: 'bot' } }] },
});

const page = (nodes: readonly unknown[], endCursor?: string) =>
  JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          reviewThreads: { pageInfo: { hasNextPage: endCursor !== undefined, endCursor }, nodes },
        },
      },
    },
  });

/** A `gh` answering the repo name, then each thread page in turn; every call recorded. */
function fakeGh(pages: readonly string[], mutation: (args: readonly string[]) => RunResult) {
  const calls: (readonly string[])[] = [];
  let next = 0;
  const gh: Gh = async (args) => {
    calls.push(args);
    if (args[0] === 'repo') return ran('{"nameWithOwner":"o/r"}');
    if (args.some((word) => word.startsWith('query=query'))) return ran(pages[next++] ?? '');
    return mutation(args);
  };
  return { gh, calls };
}

describe('the area split', () => {
  test('narrow areas win over the package that holds them; nothing is dropped', () => {
    expect(areaOf('packages/cli/src/templates/guard-raw-colour.ts')).toBe('guards');
    expect(areaOf('packages/cli/src/guards-built-in-allow.ts')).toBe('guards');
    expect(areaOf('packages/cli/src/runtime-cache-bus.ts')).toBe('realtime');
    expect(areaOf('wiki/Realtime.md')).toBe('realtime');
    expect(areaOf('packages/jobs/README.md')).toBe('data');
    expect(areaOf('packages/testing/src/preload-timeout.ts')).toBe('cli');
    expect(areaOf('.claude/commands/feature.md')).toBe('scripts');
    expect(areaOf('wiki/Auth.md')).toBe('docs');
    expect(areaOf('packages/cache/README.md')).toBe('packages');
    expect(areaOf('Dockerfile')).toBe(OTHER_AREA);
  });

  test('the markdown heads each thread with its id and place, and names the TSV to write', () => {
    const md = areaMarkdown(9, 'cli', [
      { id: 'PRRT_a', path: 'packages/cli/src/a.ts', line: 3, body: ' body \n', author: 'bot' },
    ]);
    expect(md).toContain('## PRRT_a — packages/cli/src/a.ts:3\n\nbody\n');
    expect(md).toContain('`cli.verdicts.tsv`');
  });
});

describe('the verdict TSV', () => {
  test('a good line parses; a tab inside the reply stays in the reply', () => {
    const { lines, invalid } = parseVerdicts([
      { path: 'a.tsv', text: 'PRRT_1\tFIX\tdone\there\n\nPRRT_2\tDECLINE\tno\r\n' },
    ]);
    expect(invalid).toEqual([]);
    expect(lines.map((line) => [line.id, line.verdict, line.reply, line.at])).toEqual([
      ['PRRT_1', 'FIX', 'done\there', 'a.tsv:1'],
      ['PRRT_2', 'DECLINE', 'no', 'a.tsv:3'],
    ]);
    expect(replyBody(lines[0] ?? expect.unreachable('no line'), 'abc')).toBe(
      '**FIX** (abc) — done\there',
    );
  });

  test('a bad id, verdict, empty reply or second verdict for a thread is each refused at its line', () => {
    const { invalid } = parseVerdicts([
      { path: 'a.tsv', text: 'nope\tFIX\tx\nPRRT_1\tfixed\tx\nPRRT_2\tFIX\t \nPRRT_3\tFIX\tx' },
      { path: 'b.tsv', text: 'PRRT_3\tALREADY\ty' },
    ]);
    expect(invalid.map((finding) => [finding.code, finding.at])).toEqual([
      ['X_PR_THREADS_TSV_INVALID', 'a.tsv:1'],
      ['X_PR_THREADS_TSV_INVALID', 'a.tsv:2'],
      ['X_PR_THREADS_TSV_INVALID', 'a.tsv:3'],
      ['X_PR_THREADS_TSV_INVALID', 'b.tsv:1'],
    ]);
    expect(invalid[3]?.cause).toContain('a.tsv:4');
  });
});

describe('reading threads', () => {
  test('every page is read, the cursor passed as a string, resolved threads left out', async () => {
    const { gh, calls } = fakeGh(
      [
        page([node('PRRT_1', 'a.ts'), node('PRRT_x', 'b.ts', true)], 'CUR'),
        page([node('PRRT_2', 'c.ts')]),
      ],
      () => expect.unreachable('a read mutated'),
    );
    const threads = await openThreads(gh, 5);
    expect(threads.map((thread) => thread.id)).toEqual(['PRRT_1', 'PRRT_2']);
    expect(threads[0]?.body).toBe('finding PRRT_1');
    expect(calls.at(-1)).toContain('after=CUR');
    expect(calls[1]).not.toContain('after=CUR');
  });

  test('a page claiming more with no cursor, or no pull request, is refused — never a partial list', async () => {
    const cursorless = JSON.stringify({
      data: {
        repository: {
          pullRequest: { reviewThreads: { pageInfo: { hasNextPage: true }, nodes: [] } },
        },
      },
    });
    for (const answer of [cursorless, '{"data":{"repository":{"pullRequest":null}}}']) {
      const { gh } = fakeGh([answer], () => expect.unreachable('mutated'));
      await expect(openThreads(gh, 5)).rejects.toMatchObject({ code: 'X_PR_THREADS_GH_FAILED' });
    }
    const failing: Gh = async () => ran('HTTP 401', 1);
    await expect(openThreads(failing, 5)).rejects.toMatchObject({
      code: 'X_PR_THREADS_GH_FAILED',
    });
  });

  test('--dump writes one file per area and the whole read as threads.json', async () => {
    const out = trees.make('pr-threads-');
    const { gh } = fakeGh(
      [page([node('PRRT_1', 'packages/realtime/src/a.ts'), node('PRRT_2', 'wiki/Auth.md')])],
      () => expect.unreachable('mutated'),
    );
    const result = await dump(gh, 5, out);
    expect(result.areas.map((one) => [one.area, one.count])).toEqual([
      ['docs', 1],
      ['realtime', 1],
    ]);
    expect(await Bun.file(`${out}/realtime.md`).text()).toContain('## PRRT_1 — ');
    expect(await Bun.file(`${out}/threads.json`).json()).toHaveLength(2);
  });
});

describe('resolving', () => {
  const tsv = { path: 'cli.verdicts.tsv', text: 'PRRT_1\tFIX\tdone\nPRRT_2\tDECLINE\tno\n' };
  const twoOpen = () => [page([node('PRRT_1', 'a.ts'), node('PRRT_3', 'b.ts')])];

  test('one bad line posts nothing at all', async () => {
    const gh: Gh = async () => expect.unreachable('gh ran');
    const result = await resolve(gh, 5, [{ path: 'x.tsv', text: 'PRRT_1\tMAYBE\tx' }], {
      dryRun: false,
    });
    expect(result.findings.map((finding) => finding.code)).toEqual(['X_PR_THREADS_TSV_INVALID']);
  });

  test('--dry-run reads and mutates nothing', async () => {
    const { gh } = fakeGh(twoOpen(), () => expect.unreachable('a dry run mutated'));
    const result = await resolve(gh, 5, [tsv], { dryRun: true });
    expect(result).toMatchObject({ dryRun: true, resolved: ['PRRT_1'], skipped: ['PRRT_2'] });
  });

  test('an open thread gets its reply then its resolve; a closed one is skipped', async () => {
    const { gh, calls } = fakeGh(twoOpen(), () => ran('{}'));
    const result = await resolve(gh, 5, [tsv], { dryRun: false, sha: 'abc' });
    expect(result).toMatchObject({ resolved: ['PRRT_1'], skipped: ['PRRT_2'], findings: [] });
    const mutations = calls.filter((args) => args.some((word) => word.startsWith('query=mut')));
    expect(mutations.map((args) => args[3])).toEqual([
      `query=${REPLY_MUTATION}`,
      `query=${RESOLVE_MUTATION}`,
    ]);
    expect(mutations[0]).toContain('body=**FIX** (abc) — done');
    expect(mutations[1]).toContain('id=PRRT_1');
  });

  test('a failed reply or resolve is a finding at its TSV line; the rest still run', async () => {
    const tsv2 = { path: 'v.tsv', text: 'PRRT_1\tFIX\ta\nPRRT_3\tFIX\tb\n' };
    const { gh } = fakeGh(twoOpen(), (args) =>
      (args.includes('id=PRRT_1') && args[3] === `query=${REPLY_MUTATION}`) ||
      (args.includes('id=PRRT_3') && args[3] === `query=${RESOLVE_MUTATION}`)
        ? ran('boom', 1)
        : ran('{}'),
    );
    const result = await resolve(gh, 5, [tsv2], { dryRun: false });
    expect(result.resolved).toEqual([]);
    expect(result.findings.map((finding) => finding.at)).toEqual(['v.tsv:1', 'v.tsv:2']);
    expect(result.findings[1]?.cause).toContain('is posted');
    expect(result.findings[1]?.fix).toContain('resolveReviewThread');
  });
});
