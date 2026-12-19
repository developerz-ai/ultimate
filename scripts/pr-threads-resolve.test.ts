// `scripts/pr-threads-resolve.ts`: each verdict posted and resolved only while the head its TSV was
// verified on is the PR's; any error, unreadable head or moved head stops the sweep, and ONE
// reconcile step reopens every thread the sweep closed.

import { describe, expect, test } from 'bun:test';
import type { Gh } from './pr-threads';
import { openThreads } from './pr-threads';
import { bound, fakeGh, HEAD, node, PUSHED, page, ran, UNREADABLE } from './pr-threads.fixtures';
import {
  REPLY_MUTATION,
  RESOLVE_MUTATION,
  resolve,
  THREAD_STATE_QUERY,
  UNRESOLVE_MUTATION,
} from './pr-threads-resolve';

const tsv = bound('cli.verdicts.tsv', 'PRRT_1\tFIX\tdone\nPRRT_2\tDECLINE\tno\n');
const twoOpen = () => [page([node('PRRT_1', 'a.ts'), node('PRRT_3', 'b.ts')])];
const threeOpen = () => [
  page([node('PRRT_1', 'a.ts'), node('PRRT_3', 'b.ts'), node('PRRT_4', 'c.ts')]),
];
const three = bound('v.tsv', 'PRRT_1\tFIX\ta\nPRRT_3\tFIX\tb\nPRRT_4\tFIX\tc\n');
const mutations = (calls: readonly (readonly string[])[]) =>
  calls.filter((args) => args.some((word) => word.startsWith('query=mut')));
const sent = (calls: readonly (readonly string[])[]) =>
  mutations(calls).map(
    (args) =>
      `${args[3]?.includes('unresolve') ? 'reopen' : args[3]?.includes('resolve') ? 'resolve' : 'reply'} ${args.find((word) => word.startsWith('id='))?.slice(3) ?? ''}`,
  );

describe('resolving', () => {
  test('one bad line posts nothing at all', async () => {
    const gh: Gh = async () => expect.unreachable('gh ran');
    const result = await resolve(gh, 5, [bound('x.tsv', 'PRRT_1\tMAYBE\tx')], { dryRun: false });
    expect(result.findings.map((finding) => finding.code)).toEqual(['X_PR_THREADS_TSV_INVALID']);
  });

  test('--dry-run reads the threads from GitHub and mutates nothing', async () => {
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
});

describe('any trouble stops the sweep and reopens every thread it closed', () => {
  // A failed resolve is ambiguous, and stops the sweep: PRRT_4 after it is never touched.
  test('a failed reply stops the sweep; what it closed before is reopened, the rest left', async () => {
    const { gh, calls } = fakeGh(threeOpen(), (args) =>
      args.includes('id=PRRT_3') && args[3] === `query=${REPLY_MUTATION}`
        ? ran('boom', 1)
        : ran('{}'),
    );
    const result = await resolve(gh, 5, [three], { dryRun: false });
    expect(sent(calls)).toEqual([
      'reply PRRT_1',
      'resolve PRRT_1',
      'reply PRRT_3',
      'reopen PRRT_1',
    ]);
    expect(result).toMatchObject({ resolved: [], needsRevalidation: ['PRRT_1'] });
    expect(result.findings.map((finding) => [finding.code, finding.at])).toEqual([
      ['X_PR_THREADS_GH_FAILED', 'v.tsv:3'],
    ]);
    expect(result.findings[0]?.cause).toContain('left: PRRT_3, PRRT_4');
  });

  // `gh` timed out but GitHub applied the resolve: its own `isResolved` decides, never gh's exit.
  test('a resolve gh reports failed but GitHub applied is read back and reopened', async () => {
    const first = bound('v.tsv', 'PRRT_1\tFIX\ta\n');
    const second = bound('w x.tsv', 'PRRT_3\tFIX\tb\nPRRT_4\tFIX\tc\n');
    const { gh, calls, isResolved } = fakeGh(threeOpen(), (args, github) => {
      if (args.includes('id=PRRT_3') && args[3] === `query=${RESOLVE_MUTATION}`) {
        github.setResolved('PRRT_3', true);
        return ran('context deadline exceeded', 1);
      }
      return ran('{}');
    });
    const result = await resolve(gh, 5, [first, second], { dryRun: false });
    expect(result.needsRevalidation).toEqual(['PRRT_1', 'PRRT_3']);
    expect(isResolved('PRRT_1') || isResolved('PRRT_3')).toBe(false);
    expect(sent(calls).filter((one) => one.includes('PRRT_4'))).toEqual([]);
    // The head never moved: the fix is the same head-checked sweep, over BOTH files.
    expect(result.findings[0]?.fix).toStartWith(
      "bun run scripts/pr-threads.ts --resolve 5 v.tsv 'w x.tsv' --json",
    );
    expect(result.findings[0]?.fix).toContain('last comment');
  });

  // The resolve truly failed: GitHub says open, so there is nothing of it to reopen.
  // A failed or timed-out resolve can still land LATER: one open read proves nothing, so it stays
  // ambiguous, with the exact state check and reopen printed, and recovery is never complete.
  test('a failed resolve is ambiguous whatever isResolved reads, and says how to check it', async () => {
    const { gh } = fakeGh(threeOpen(), (args) =>
      args.includes('id=PRRT_3') && args[3] === `query=${RESOLVE_MUTATION}`
        ? ran('context deadline exceeded', 1)
        : ran('{}'),
    );
    const result = await resolve(gh, 5, [three], { dryRun: false });
    expect(result.needsRevalidation).toEqual(['PRRT_1', 'PRRT_3']);
    expect(result.ambiguous).toEqual(['PRRT_3']);
    expect(result.findings[0]?.cause).toContain('recovery is not complete');
    const check = result.findings.find(
      (finding) => finding.at === 'v.tsv:3' && finding.cause.includes('ambiguous'),
    );
    expect(check?.fix).toBe(
      `gh api graphql -f query='${THREAD_STATE_QUERY}' -f id=PRRT_3   # "isResolved": true → gh api graphql -f query='${UNRESOLVE_MUTATION}' -f id=PRRT_3`,
    );
  });

  // A push while a reply failed: the head is read again, so the fix is re-verify, never a rerun.
  test('a failed mutation reads the head again before choosing the fix', async () => {
    const { gh } = fakeGh(threeOpen(), (args, github) => {
      if (args.includes('id=PRRT_3') && args[3] === `query=${REPLY_MUTATION}`) {
        github.push(PUSHED);
        return ran('boom', 1);
      }
      return ran('{}');
    });
    const result = await resolve(gh, 5, [three], { dryRun: false });
    expect(result.findings[0]?.fix).toContain('--dump 5');
    expect(result.findings[0]?.fix).not.toContain('--resolve 5');
  });

  test('a push during a resolve reopens what the sweep closed and says re-verify', async () => {
    const { gh, calls } = fakeGh(threeOpen(), (args, github) => {
      if (args.includes('id=PRRT_3') && args[3] === `query=${RESOLVE_MUTATION}`)
        github.push(PUSHED);
      return ran('{}');
    });
    const result = await resolve(gh, 5, [three], { dryRun: false });
    expect(result.needsRevalidation).toEqual(['PRRT_1', 'PRRT_3']);
    expect(sent(calls).slice(-2)).toEqual(['reopen PRRT_1', 'reopen PRRT_3']);
    expect(result.findings[0]?.code).toBe('X_PR_THREADS_TSV_INVALID');
    expect(result.findings[0]?.cause).toContain(PUSHED);
    expect(result.findings[0]?.fix).toContain('--dump 5');
    expect(sent(calls).some((one) => one.includes('PRRT_4'))).toBe(false);
  });

  // An unreadable head is an unknown head: reopened as a moved one is, never only "rerun".
  test('a head read that fails after a resolve reopens the thread', async () => {
    const one = bound('v.tsv', 'PRRT_1\tFIX\ta\n');
    const { gh, calls, isResolved } = fakeGh(twoOpen(), (args, github) => {
      if (args[3] === `query=${RESOLVE_MUTATION}`) github.push(UNREADABLE);
      return ran('{}');
    });
    const result = await resolve(gh, 5, [one], { dryRun: false });
    expect(result).toMatchObject({ resolved: [], needsRevalidation: ['PRRT_1'] });
    expect(sent(calls).at(-1)).toBe('reopen PRRT_1');
    expect(isResolved('PRRT_1')).toBe(false);
    expect(result.findings[0]?.code).toBe('X_PR_THREADS_GH_FAILED');
    expect(result.findings[0]?.fix).toContain('headRefOid');
  });

  // Each thread still closed gets its own pasteable reopen, built from the mutation itself.
  test('a reopen that fails prints one reopen command per thread, from UNRESOLVE_MUTATION', async () => {
    const { gh } = fakeGh(threeOpen(), (args, github) => {
      if (args.includes('id=PRRT_3') && args[3] === `query=${RESOLVE_MUTATION}`)
        github.push(PUSHED);
      return args[3] === `query=${UNRESOLVE_MUTATION}` ? ran('boom', 1) : ran('{}');
    });
    const result = await resolve(gh, 5, [three], { dryRun: false });
    const reopen = result.findings.filter((finding) => finding.cause.includes('still closed'));
    expect(reopen.map((finding) => finding.at)).toEqual(['v.tsv:2', 'v.tsv:3']);
    // Still closed and unverified: counted where the summary counts them.
    expect(result.needsRevalidation).toEqual(['PRRT_1', 'PRRT_3']);
    for (const [index, id] of ['PRRT_1', 'PRRT_3'].entries()) {
      expect(reopen[index]?.fix).toBe(
        `gh api graphql -f query='${UNRESOLVE_MUTATION}' -f id=${id}`,
      );
    }
  });

  // A HANDOFF reply posted, then the head read answers 502: the report still names it.
  test('a HANDOFF reply then an unreadable head keeps the progress report', async () => {
    const handoff = bound('h.tsv', 'PRRT_1\tHANDOFF\tS2 owns it\nPRRT_3\tFIX\tb\n');
    const { gh, calls } = fakeGh(twoOpen(), (args, github) => {
      if (args[3] === `query=${REPLY_MUTATION}` && args.includes('id=PRRT_1'))
        github.push(UNREADABLE);
      return ran('{}');
    });
    const result = await resolve(gh, 5, [handoff], { dryRun: false });
    expect(result.handedOff).toEqual(['PRRT_1']);
    expect(result.findings.map((finding) => finding.code)).toEqual(['X_PR_THREADS_GH_FAILED']);
    expect(result.findings[0]?.cause).toContain('left: PRRT_3');
    expect(sent(calls)).toEqual(['reply PRRT_1']);
  });

  // A HANDOFF-only sweep: the head read at the END is what catches the 502.
  test('a HANDOFF-only sweep whose final head read fails is not a clean sweep', async () => {
    const handoff = bound('h.tsv', 'PRRT_1\tHANDOFF\tS2 owns it\n');
    const { gh, calls } = fakeGh(twoOpen(), (args, github) => {
      if (args[3] === `query=${REPLY_MUTATION}`) github.push(UNREADABLE);
      return ran('{}');
    });
    const result = await resolve(gh, 5, [handoff], { dryRun: false });
    expect(result.handedOff).toEqual(['PRRT_1']);
    expect(result.findings.map((finding) => finding.code)).toEqual(['X_PR_THREADS_GH_FAILED']);
    expect(sent(calls)).toEqual(['reply PRRT_1']);
  });

  // A HANDOFF is still owed by someone: answered on its thread, left open for pr-ready to count.
  test('a HANDOFF is replied to and left open', async () => {
    const handoff = bound('h.tsv', 'PRRT_1\tHANDOFF\tS2 owns it\n');
    const { gh, calls } = fakeGh(twoOpen(), () => ran('{}'));
    const result = await resolve(gh, 5, [handoff], { dryRun: false });
    expect(result).toMatchObject({ resolved: [], handedOff: ['PRRT_1'], findings: [] });
    expect(sent(calls)).toEqual(['reply PRRT_1']);
    const dry = await resolve(fakeGh(twoOpen(), () => ran('{}')).gh, 5, [handoff], {
      dryRun: true,
    });
    expect(dry).toMatchObject({ resolved: [], handedOff: ['PRRT_1'] });
  });

  // A rerun after a reopen: the reply is still the thread's last comment, so only the resolve goes.
  test('a reply already last on its thread is not posted twice', async () => {
    const posted = `**FIX** (${HEAD}) — done`;
    const pages = [page([node('PRRT_1', 'a.ts', false, posted), node('PRRT_3', 'b.ts')])];
    const { gh, calls } = fakeGh(pages, () => ran('{}'));
    const result = await resolve(gh, 5, [tsv], { dryRun: false });
    expect(result.resolved).toEqual(['PRRT_1']);
    expect(sent(calls)).toEqual(['resolve PRRT_1']);
  });
});
