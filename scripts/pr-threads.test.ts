// `scripts/pr-threads.ts`: the area split, the verdict TSV contract, and both ends of a sweep over
// a recording `gh` — so no test reaches GitHub, and a sweep's every call is asserted.

import { afterAll, describe, expect, test } from 'bun:test';
import { tempTrees } from '../packages/testing/src/temp-tree';
import type { Gh } from './pr-threads';
import { dump, openThreads } from './pr-threads';
import { bound, fakeGh, HEAD, node, PUSHED, page, ran } from './pr-threads.fixtures';
import { areaMarkdown, areaOf, OTHER_AREA, parseVerdicts, replyBody } from './pr-threads-plan';

const trees = tempTrees();
afterAll(() => trees.dispose());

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
    // No header: one is INSERTED above the first verdict.
    expect(noHead.invalid[0]?.fix).toContain('sed -i "1i # head');
    const short = parseVerdicts(5, [bound('s.tsv', 'PRRT_1\tFIX\tx\n', HEAD.slice(0, 9))]);
    expect(short.invalid.map((one) => one.at)).toEqual(['s.tsv:1']);
    // A header already there: it is REPLACED — a second one would read as a bad verdict row.
    expect(short.invalid[0]?.fix).toContain('sed -i "1s/.*/# head');
    expect(short.invalid[0]?.fix).not.toContain('1i');
    const split = parseVerdicts(5, [
      bound('a.tsv', 'PRRT_1\tFIX\tx\n'),
      bound('b.tsv', 'PRRT_2\tFIX\ty\n', PUSHED),
    ]);
    expect(split.invalid.map((one) => one.at)).toEqual(['b.tsv:1']);
    expect(split.invalid[0]?.cause).toContain(HEAD);
    // Two heads: re-verify one file's fixes on the other's head first, then replace its header.
    expect(split.invalid[0]?.fix).toContain('sed -i "1s/.*/# head');
    expect(split.invalid[0]?.fix).toContain('re-verify');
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
