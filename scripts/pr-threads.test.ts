// `scripts/pr-threads.ts`: the area split, the verdict TSV contract, and both ends of a sweep over
// a recording `gh` — so no test reaches GitHub, and a sweep's every call is asserted.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun has no chmod primitive, and the fake `gh` must be executable.
import { chmodSync } from 'node:fs';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { tempTrees } from '../packages/testing/src/temp-tree';
import type { Gh } from './pr-threads';
import { dump, openThreads, resolve } from './pr-threads';
import { bound, fakeGh, HEAD, node, PUSHED, page, ran } from './pr-threads.fixtures';
import { areaMarkdown, areaOf, OTHER_AREA, parseVerdicts, replyBody } from './pr-threads-plan';

const trees = tempTrees();
const REPO = join(import.meta.dir, '..');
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
    const short = parseVerdicts(5, [bound('s.tsv', 'PRRT_1\tFIX\tx\n', HEAD.slice(0, 9))]);
    expect(short.invalid.map((one) => one.at)).toEqual(['s.tsv:1']);
    const split = parseVerdicts(5, [
      bound('a.tsv', 'PRRT_1\tFIX\tx\n'),
      bound('b.tsv', 'PRRT_2\tFIX\ty\n', PUSHED),
    ]);
    expect(split.invalid.map((one) => one.at)).toEqual(['b.tsv:1']);
    expect(split.invalid[0]?.cause).toContain(HEAD);
    expect(split.invalid[0]?.fix).toContain('re-verify');
    expect(split.head).toBeUndefined();
    // Every repair is the portable `--stamp`, never a GNU-only `sed -i`.
    for (const one of [noHead, short, split]) expect(one.invalid[0]?.fix).not.toContain('sed');
  });

  test('a file with no verdict rows says so, never asks for a header', () => {
    const empty = parseVerdicts(5, [
      { path: 'e.tsv', text: '\n' },
      bound('a.tsv', 'PRRT_1\tFIX\tx\n'),
    ]);
    expect(empty.invalid.map((one) => one.at)).toEqual(['e.tsv:1']);
    expect(empty.invalid[0]?.cause).toContain('no verdict');
    expect(empty.invalid[0]?.fix).toContain('--resolve 5 a.tsv --dry-run');
    // The only file, empty: an edit instruction naming it, never a command with bare `<…|…>`.
    const sole = parseVerdicts(5, [{ path: 'e.tsv', text: '' }]);
    expect(sole.invalid[0]?.fix).toStartWith('edit e.tsv');
  });
});

/**
 * The repair a finding prints, RUN: its command part through `sh`, against TSVs in a temp dir. On
 * PATH a fake `git` answers `rev-parse HEAD` — the checkout the fixes were verified in — and
 * nothing else, and a fake `gh` fails: a repair that stamps the PR's LATEST head instead fails.
 */
async function runRepair(fix: string, cwd: string): Promise<{ code: number; output: string }> {
  const bin = join(cwd, 'bin');
  await Bun.write(
    join(bin, 'git'),
    `#!/bin/sh\n[ "$*" = "rev-parse HEAD" ] && echo ${HEAD} && exit 0\necho "unexpected git $*" >&2\nexit 1\n`,
  );
  await Bun.write(join(bin, 'gh'), '#!/bin/sh\necho "gh must not be asked" >&2\nexit 1\n');
  chmodSync(join(bin, 'git'), 0o755);
  chmodSync(join(bin, 'gh'), 0o755);
  const command = fix.split('   # ')[0] ?? '';
  const run = Bun.spawnSync(['sh', '-c', command], {
    cwd: REPO,
    timeout: 60_000,
    env: { ...Bun.env, PATH: `${bin}:${Bun.env['PATH'] ?? ''}` },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  // `null` when the timeout killed it (`@types/bun` 1.5.0 says so): a failed run, never a pass.
  return { code: run.exitCode ?? -1, output: `${run.stdout.toString()}${run.stderr.toString()}` };
}

describe('the header repair, run as printed', () => {
  const reparse = async (paths: readonly string[]) =>
    parseVerdicts(
      5,
      await Promise.all(paths.map(async (path) => ({ path, text: await Bun.file(path).text() }))),
    );

  test('a missing, a malformed and a conflicting header each repair to one valid set', async () => {
    const dir = trees.make('pr-threads-stamp-');
    const cases = [
      { files: { 'n.tsv': 'PRRT_1\tFIX\tx\n' } },
      { files: { 's.tsv': `# head ${HEAD.slice(0, 9)}\nPRRT_1\tFIX\tx\n` } },
      {
        files: {
          'a.tsv': `# head ${PUSHED}\nPRRT_1\tFIX\tx\n`,
          'b.tsv': `# head ${HEAD}\nPRRT_2\tFIX\ty\n`,
        },
      },
    ];
    for (const [index, one] of cases.entries()) {
      const paths: string[] = [];
      for (const [name, text] of Object.entries(one.files)) {
        const path = join(dir, String(index), name);
        await Bun.write(path, text);
        paths.push(path);
      }
      const before = await reparse(paths);
      const fix = before.invalid[0]?.fix ?? expect.unreachable('no repair printed');
      // The head the operator verified on: this checkout's, never the PR's latest.
      expect(fix).toContain('--head "$(git rev-parse HEAD)"');
      const ran = await runRepair(fix, join(dir, String(index)));
      expect(ran).toMatchObject({ code: 0 });
      const after = await reparse(paths);
      expect(after.invalid).toEqual([]);
      expect(after.head).toBe(HEAD);
      expect(after.lines.length).toBe(paths.length);
      // Stamped to the checkout, yet a PR whose head is elsewhere still refuses the whole set.
      const files = await Promise.all(
        paths.map(async (path) => ({ path, text: await Bun.file(path).text() })),
      );
      const { gh, calls } = fakeGh([page([node('PRRT_1', 'a.ts')], undefined, PUSHED)], () =>
        expect.unreachable('a stale set mutated'),
      );
      const stale = await resolve(gh, 5, files, { dryRun: false });
      expect(stale.findings.map((finding) => finding.code)).toEqual(['X_PR_THREADS_TSV_INVALID']);
      expect(calls.some((call) => call.join(' ').includes('mutation'))).toBe(false);
    }
  }, 30_000);

  test('--stamp refuses a TSV with no verdict rows, and writes nothing', async () => {
    const dir = trees.make('pr-threads-stamp-empty-');
    const empty = join(dir, 'e.tsv');
    await Bun.write(empty, '');
    const ran = await runRepair(
      `bun run scripts/pr-threads.ts --stamp ${empty} --head ${HEAD}`,
      dir,
    );
    expect(ran.code).not.toBe(0);
    expect(ran.output).toContain('X_PR_THREADS_TSV_INVALID');
    expect(ran.output).toContain('no verdict');
    expect(await Bun.file(empty).text()).toBe('');
  }, 30_000);

  // A stamp is a write: a --dry-run beside it is refused before any file is touched.
  test('--stamp with --dry-run is refused, and writes nothing', async () => {
    const dir = trees.make('pr-threads-stamp-dry-');
    const tsv = join(dir, 'n.tsv');
    await Bun.write(tsv, 'PRRT_1\tFIX\tx\n');
    const ran = await runRepair(
      `bun run scripts/pr-threads.ts --stamp ${tsv} --head ${HEAD} --dry-run`,
      dir,
    );
    expect(ran.code).not.toBe(0);
    expect(ran.output).toContain('X_CLI_BAD_FLAG');
    expect(await Bun.file(tsv).text()).toBe('PRRT_1\tFIX\tx\n');
  }, 30_000);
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
