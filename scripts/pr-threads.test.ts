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

const HEAD = 'abc1234def5678abc1234def5678abc1234def56';
const PUSHED = '9999999def5678abc1234def5678abc1234def56';

/** A verdict TSV bound to the head its fixes were verified on: `# head <sha>` first. */
const bound = (path: string, body: string, head = HEAD) => ({
  path,
  text: `# head ${head}\n${body}`,
});

const node = (id: string, path: string, isResolved = false, lastReply = `finding ${id}`) => ({
  id,
  isResolved,
  path,
  line: 7,
  comments: { nodes: [{ body: `finding ${id}`, author: { login: 'bot' } }] },
  latest: { nodes: [{ body: lastReply }] },
});

const page = (nodes: readonly unknown[], endCursor?: string, head = HEAD) =>
  JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          headRefOid: head,
          reviewThreads: { pageInfo: { hasNextPage: endCursor !== undefined, endCursor }, nodes },
        },
      },
    },
  });

/**
 * A `gh` answering the repo name, each thread page in turn, and the head re-read before each
 * mutation from `heads` (the last one repeating); every call recorded.
 */
function fakeGh(
  pages: readonly string[],
  mutation: (args: readonly string[]) => RunResult,
  heads: readonly string[] = [HEAD],
) {
  const calls: (readonly string[])[] = [];
  let next = 0;
  let reads = 0;
  const gh: Gh = async (args) => {
    calls.push(args);
    if (args[0] === 'repo') return ran('{"nameWithOwner":"o/r"}');
    if (args.some((word) => word.startsWith('query=query') && word.includes('reviewThreads')))
      return ran(pages[next++] ?? '');
    if (args.some((word) => word.startsWith('query=query'))) {
      const head = heads[Math.min(reads++, heads.length - 1)];
      return ran(JSON.stringify({ data: { repository: { pullRequest: { headRefOid: head } } } }));
    }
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
    const md = areaMarkdown(9, 'cli', HEAD, [
      {
        id: 'PRRT_a',
        path: 'packages/cli/src/a.ts',
        line: 3,
        body: ' body \n',
        author: 'bot',
        lastReply: '',
      },
    ]);
    expect(md).toContain('## PRRT_a — packages/cli/src/a.ts:3\n\nbody\n');
    expect(md).toContain('`cli.verdicts.tsv`');
    // The head the sweep read is named; the head the verdicts resolve against is the pushed one.
    expect(md).toContain(`Swept at \`${HEAD}\``);
    // The TSV names the head its fixes were verified on — the pushed one, never the one swept.
    expect(md).toContain('# head <40-hex sha>');
    expect(md).toContain('--resolve 9 <tsv…>');
    expect(md).not.toContain('--sha');
  });
});

describe('the verdict TSV', () => {
  test('a good line parses; a tab inside the reply stays in the reply', () => {
    const { lines, invalid, head } = parseVerdicts(5, [
      bound('a.tsv', 'PRRT_1\tFIX\tdone\there\n\nPRRT_2\tDECLINE\tno\r\n'),
    ]);
    expect(invalid).toEqual([]);
    expect(head).toBe(HEAD);
    expect(lines.map((line) => [line.id, line.verdict, line.reply, line.at])).toEqual([
      ['PRRT_1', 'FIX', 'done\there', 'a.tsv:2'],
      ['PRRT_2', 'DECLINE', 'no', 'a.tsv:4'],
    ]);
    expect(replyBody(lines[0] ?? expect.unreachable('no line'), 'abc')).toBe(
      '**FIX** (abc) — done\there',
    );
  });

  test('a bad id, verdict, empty reply or second verdict for a thread is each refused at its line', () => {
    const { invalid } = parseVerdicts(5, [
      bound('a.tsv', 'nope\tFIX\tx\nPRRT_1\tfixed\tx\nPRRT_2\tFIX\t \nPRRT_3\tFIX\tx'),
      bound('b.tsv', 'PRRT_3\tALREADY\ty'),
    ]);
    expect(invalid.map((finding) => [finding.code, finding.at])).toEqual([
      ['X_PR_THREADS_TSV_INVALID', 'a.tsv:2'],
      ['X_PR_THREADS_TSV_INVALID', 'a.tsv:3'],
      ['X_PR_THREADS_TSV_INVALID', 'a.tsv:4'],
      ['X_PR_THREADS_TSV_INVALID', 'b.tsv:2'],
    ]);
    expect(invalid[3]?.cause).toContain('a.tsv:5');
    // The fix is a command to paste: the PR number in place, never a `<pr>` the shell redirects.
    expect(invalid[0]?.fix).toStartWith(
      'bun run scripts/pr-threads.ts --resolve 5 a.tsv --dry-run',
    );
  });

  // The binding is the file's, never a flag's: no head, a short one, or two files that disagree.
  test('a file with no `# head <40-hex>` first, or files on two heads, is refused', () => {
    const noHead = parseVerdicts(5, [{ path: 'n.tsv', text: 'PRRT_1\tFIX\tx\n' }]);
    expect(noHead.invalid.map((one) => [one.code, one.at])).toEqual([
      ['X_PR_THREADS_TSV_INVALID', 'n.tsv:1'],
    ]);
    expect(noHead.invalid[0]?.fix).toContain('# head');
    const short = parseVerdicts(5, [bound('s.tsv', 'PRRT_1\tFIX\tx\n', HEAD.slice(0, 9))]);
    expect(short.invalid.map((one) => one.at)).toEqual(['s.tsv:1']);
    const split = parseVerdicts(5, [
      bound('a.tsv', 'PRRT_1\tFIX\tx\n'),
      bound('b.tsv', 'PRRT_2\tFIX\ty\n', PUSHED),
    ]);
    expect(split.invalid.map((one) => one.at)).toEqual(['b.tsv:1']);
    expect(split.invalid[0]?.cause).toContain(HEAD);
    expect(split.head).toBeUndefined();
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
    const { head, threads } = await openThreads(gh, 5);
    expect(head).toBe(HEAD);
    // `-F` types a value: a repository named `true` would be a boolean for a `String!`.
    expect(calls[1]?.join(' ')).toContain('-f owner=o -f name=r -F number=5');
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
    expect(await Bun.file(`${out}/threads.json`).json()).toMatchObject({ pr: 5, head: HEAD });
    expect(result.head).toBe(HEAD);
  });
});

describe('resolving', () => {
  const tsv = bound('cli.verdicts.tsv', 'PRRT_1\tFIX\tdone\nPRRT_2\tDECLINE\tno\n');
  const twoOpen = () => [page([node('PRRT_1', 'a.ts'), node('PRRT_3', 'b.ts')])];
  const mutations = (calls: readonly (readonly string[])[]) =>
    calls.filter((args) => args.some((word) => word.startsWith('query=mut')));

  test('one bad line posts nothing at all', async () => {
    const gh: Gh = async () => expect.unreachable('gh ran');
    const result = await resolve(gh, 5, [bound('x.tsv', 'PRRT_1\tMAYBE\tx')], { dryRun: false });
    expect(result.findings.map((finding) => finding.code)).toEqual(['X_PR_THREADS_TSV_INVALID']);
  });

  test('--dry-run reads and mutates nothing', async () => {
    const { gh } = fakeGh(twoOpen(), () => expect.unreachable('a dry run mutated'));
    const result = await resolve(gh, 5, [tsv], { dryRun: true });
    expect(result).toMatchObject({ dryRun: true, resolved: ['PRRT_1'], skipped: ['PRRT_2'] });
  });

  test('an open thread gets its reply then its resolve; a closed one is skipped', async () => {
    const { gh, calls } = fakeGh(twoOpen(), () => ran('{}'));
    const result = await resolve(gh, 5, [tsv], { dryRun: false });
    expect(result).toMatchObject({ resolved: ['PRRT_1'], skipped: ['PRRT_2'], findings: [] });
    expect(mutations(calls).map((args) => args[3])).toEqual([
      `query=${REPLY_MUTATION}`,
      `query=${RESOLVE_MUTATION}`,
    ]);
    expect(mutations(calls)[0]).toContain(`body=**FIX** (${HEAD}) — done`);
    expect(mutations(calls)[1]).toContain('id=PRRT_1');
  });

  test('a failed reply or resolve is a finding at its TSV line; the rest still run', async () => {
    const tsv2 = bound('v.tsv', 'PRRT_1\tFIX\ta\nPRRT_3\tFIX\tb\n');
    const { gh } = fakeGh(twoOpen(), (args) =>
      (args.includes('id=PRRT_1') && args[3] === `query=${REPLY_MUTATION}`) ||
      (args.includes('id=PRRT_3') && args[3] === `query=${RESOLVE_MUTATION}`)
        ? ran('boom', 1)
        : ran('{}'),
    );
    const result = await resolve(gh, 5, [tsv2], { dryRun: false });
    expect(result.resolved).toEqual([]);
    expect(result.findings.map((finding) => finding.at)).toEqual(['v.tsv:2', 'v.tsv:3']);
    expect(result.findings[1]?.cause).toContain('is posted');
    // The fix reruns the head-checked sweep, never a bare resolve a later push would slip past.
    expect(result.findings[1]?.fix).toStartWith('bun run scripts/pr-threads.ts --resolve 5 v.tsv');
    expect(result.findings[1]?.fix).not.toContain('resolveReviewThread');
  });

  // A push after verification: the fixes were checked on code that is no longer the head.
  test('verdicts bound to a head that is not the PR head are refused whole, nothing posted', async () => {
    for (const dryRun of [false, true]) {
      const pages = [page([node('PRRT_1', 'a.ts')], undefined, PUSHED)];
      const stale = fakeGh(pages, () => expect.unreachable('a stale sweep mutated'), [PUSHED]);
      const result = await resolve(stale.gh, 5, [tsv], { dryRun });
      expect(result.resolved).toEqual([]);
      expect(result.findings.map((finding) => finding.code)).toEqual(['X_PR_THREADS_TSV_INVALID']);
      expect(result.findings[0]?.cause).toContain(PUSHED);
      expect(result.findings[0]?.fix).toContain('--dump 5');
    }
  });

  // A push mid-read: the pages after it describe threads on another revision.
  test('a thread page read at another head is refused, never merged into one sweep', async () => {
    const { gh } = fakeGh(
      [page([node('PRRT_1', 'a.ts')], 'CUR'), page([node('PRRT_2', 'c.ts')], undefined, PUSHED)],
      () => expect.unreachable('a read mutated'),
    );
    await expect(openThreads(gh, 5)).rejects.toMatchObject({
      code: 'X_PR_THREADS_GH_FAILED',
      cause: expect.stringContaining(PUSHED),
    });
  });

  // A push between two mutations: the rest would be resolved against code nobody checked.
  test('a push mid-sweep stops it before the next mutation, naming what is done and left', async () => {
    const tsv2 = bound('v.tsv', 'PRRT_1\tFIX\ta\nPRRT_3\tFIX\tb\n');
    // Read before PRRT_1's reply, before and after its resolve; the push lands before PRRT_3's.
    const { gh, calls } = fakeGh(twoOpen(), () => ran('{}'), [HEAD, HEAD, HEAD, PUSHED]);
    const result = await resolve(gh, 5, [tsv2], { dryRun: false });
    expect(result.resolved).toEqual(['PRRT_1']);
    expect(result.findings.map((finding) => finding.code)).toEqual(['X_PR_THREADS_TSV_INVALID']);
    expect(result.findings[0]?.cause).toContain(PUSHED);
    expect(result.findings[0]?.cause).toContain('done: PRRT_1');
    expect(result.findings[0]?.cause).toContain('left: PRRT_3');
    // Re-verify on the new head: a fresh dump, never the old verdicts rebound to it.
    expect(result.findings[0]?.fix).toContain('--dump 5');
    expect(result.findings[0]?.fix).not.toContain('--sha');
    expect(mutations(calls).some((args) => args.includes('id=PRRT_3'))).toBe(false);
  });

  // A push that lands while GitHub applies the resolve: the thread closed on code nobody checked.
  test('a head moved across a resolve marks that thread needsRevalidation and stops', async () => {
    const tsv2 = bound('v.tsv', 'PRRT_1\tFIX\ta\nPRRT_3\tFIX\tb\n');
    const { gh, calls } = fakeGh(twoOpen(), () => ran('{}'), [HEAD, HEAD, PUSHED]);
    const result = await resolve(gh, 5, [tsv2], { dryRun: false });
    expect(result.resolved).toEqual([]);
    expect(result.needsRevalidation).toEqual(['PRRT_1']);
    expect(result.findings[0]?.cause).toContain('PRRT_1');
    expect(mutations(calls).some((args) => args.includes('id=PRRT_3'))).toBe(false);
  });

  // A HANDOFF is still owed by someone: answered on its thread, left open for pr-ready to count.
  test('a HANDOFF is replied to and left open', async () => {
    const handoff = bound('h.tsv', 'PRRT_1\tHANDOFF\tS2 owns it\n');
    const { gh, calls } = fakeGh(twoOpen(), () => ran('{}'));
    const result = await resolve(gh, 5, [handoff], { dryRun: false });
    expect(result).toMatchObject({ resolved: [], handedOff: ['PRRT_1'], findings: [] });
    expect(mutations(calls).map((args) => args[3])).toEqual([`query=${REPLY_MUTATION}`]);
    const dry = await resolve(fakeGh(twoOpen(), () => ran('{}')).gh, 5, [handoff], {
      dryRun: true,
    });
    expect(dry).toMatchObject({ resolved: [], handedOff: ['PRRT_1'] });
  });

  // The reply posted and the resolve failed: a rerun owes the resolve alone, never a second reply.
  test('a reply already last on its thread is not posted twice', async () => {
    const posted = `**FIX** (${HEAD}) — done`;
    const pages = [page([node('PRRT_1', 'a.ts', false, posted), node('PRRT_3', 'b.ts')])];
    const { gh, calls } = fakeGh(pages, () => ran('{}'));
    const result = await resolve(gh, 5, [tsv], { dryRun: false });
    expect(result.resolved).toEqual(['PRRT_1']);
    expect(mutations(calls).map((args) => args[3])).toEqual([`query=${RESOLVE_MUTATION}`]);
    const handoff = bound('h.tsv', 'PRRT_1\tHANDOFF\tlater\n');
    const again = [page([node('PRRT_1', 'a.ts', false, `**HANDOFF** (${HEAD}) — later`)])];
    const rerun = fakeGh(again, () => expect.unreachable('a HANDOFF was posted twice'));
    expect(await resolve(rerun.gh, 5, [handoff], { dryRun: false })).toMatchObject({
      handedOff: ['PRRT_1'],
      findings: [],
    });
  });
});
