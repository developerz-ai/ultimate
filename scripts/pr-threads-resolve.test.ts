// `scripts/pr-threads-resolve.ts`: each verdict posted and resolved only while the head its TSV was
// verified on is the PR's — re-read around every mutation, the sweep stopped the moment it moves.

import { describe, expect, test } from 'bun:test';
import type { Gh } from './pr-threads';
import { openThreads } from './pr-threads';
import { bound, fakeGh, HEAD, node, PUSHED, page, ran, UNREADABLE } from './pr-threads.fixtures';
import {
  REPLY_MUTATION,
  RESOLVE_MUTATION,
  resolve,
  UNRESOLVE_MUTATION,
} from './pr-threads-resolve';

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
    // Two files, the failed resolve in the second: the retry must name both, or it drops it.
    const first = bound('v.tsv', 'PRRT_1\tFIX\ta\n');
    const second = bound('w x.tsv', 'PRRT_3\tFIX\tb\n');
    const { gh } = fakeGh(twoOpen(), (args) =>
      (args.includes('id=PRRT_1') && args[3] === `query=${REPLY_MUTATION}`) ||
      (args.includes('id=PRRT_3') && args[3] === `query=${RESOLVE_MUTATION}`)
        ? ran('boom', 1)
        : ran('{}'),
    );
    const result = await resolve(gh, 5, [first, second], { dryRun: false });
    expect(result.resolved).toEqual([]);
    expect(result.findings.map((finding) => finding.at)).toEqual(['v.tsv:2', 'w x.tsv:2']);
    expect(result.findings[1]?.cause).toContain('is posted');
    // The fix reruns the head-checked sweep, never a bare resolve a later push would slip past.
    expect(result.findings[1]?.fix).toStartWith(
      "bun run scripts/pr-threads.ts --resolve 5 v.tsv 'w x.tsv' --json",
    );
    expect(result.findings[1]?.fix).not.toContain('resolveReviewThread');
    // The skip holds only while the reply is still the thread's last comment.
    expect(result.findings[1]?.fix).toContain('last comment');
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

  // A push that lands while GitHub applies the resolve: the thread closed on code nobody checked,
  // so it is reopened — a fresh dump reads open threads only, and would never see it again.
  const pushDuringResolve =
    (reopen: 'ok' | 'fails') => (args: readonly string[], push: (head: string) => void) => {
      if (args[3] === `query=${RESOLVE_MUTATION}`) push(PUSHED);
      if (args[3] === `query=${UNRESOLVE_MUTATION}` && reopen === 'fails') return ran('boom', 1);
      return ran('{}');
    };

  test('a push during a resolve reopens that thread, marks it needsRevalidation and stops', async () => {
    const tsv2 = bound('v.tsv', 'PRRT_1\tFIX\ta\nPRRT_3\tFIX\tb\n');
    const { gh, calls } = fakeGh(twoOpen(), pushDuringResolve('ok'));
    const result = await resolve(gh, 5, [tsv2], { dryRun: false });
    expect(result.resolved).toEqual([]);
    expect(result.needsRevalidation).toEqual(['PRRT_1']);
    expect(result.findings[0]?.cause).toContain('PRRT_1');
    expect(result.findings[0]?.cause).toContain('reopened');
    expect(mutations(calls).map((args) => [args[3], args.at(-1)])).toEqual([
      [`query=${REPLY_MUTATION}`, `body=**FIX** (${HEAD}) — a`],
      [`query=${RESOLVE_MUTATION}`, 'id=PRRT_1'],
      [`query=${UNRESOLVE_MUTATION}`, 'id=PRRT_1'],
    ]);
  });

  test('a reopen that fails names the exact call that reopens the thread', async () => {
    const tsv2 = bound('v.tsv', 'PRRT_1\tFIX\ta\n');
    const { gh } = fakeGh(twoOpen(), pushDuringResolve('fails'));
    const result = await resolve(gh, 5, [tsv2], { dryRun: false });
    expect(result.needsRevalidation).toEqual(['PRRT_1']);
    expect(result.findings.map((finding) => finding.code)).toContain('X_PR_THREADS_GH_FAILED');
    const reopen = result.findings.find((finding) => finding.code === 'X_PR_THREADS_GH_FAILED');
    expect(reopen?.cause).toContain('still closed');
    expect(reopen?.fix).toContain('unresolveReviewThread');
    expect(reopen?.fix).toContain('id=PRRT_1');
  });

  // The resolve landed and the head could not be read back: whether a push slipped in is unknown.
  test('a head read that fails after a resolve stops the sweep, the thread unverified', async () => {
    const tsv2 = bound('v.tsv', 'PRRT_1\tFIX\ta\nPRRT_3\tFIX\tb\n');
    const { gh, calls } = fakeGh(twoOpen(), (args, push) => {
      if (args[3] === `query=${RESOLVE_MUTATION}`) push(UNREADABLE);
      return ran('{}');
    });
    const result = await resolve(gh, 5, [tsv2], { dryRun: false });
    expect(result.resolved).toEqual([]);
    expect(result.needsRevalidation).toEqual(['PRRT_1']);
    expect(result.findings.map((finding) => finding.code)).toEqual(['X_PR_THREADS_GH_FAILED']);
    expect(result.findings[0]?.cause).toContain('PRRT_1');
    expect(result.findings[0]?.cause).toContain('unverified');
    expect(result.findings[0]?.cause).toContain('left: PRRT_3');
    expect(mutations(calls).some((args) => args.includes('id=PRRT_3'))).toBe(false);
  });

  // A push while the HANDOFF reply lands: the answer went out on code nobody checked.
  test('a push during a HANDOFF reply is reported, the thread left open', async () => {
    const handoff = bound('h.tsv', 'PRRT_1\tHANDOFF\tS2 owns it\n');
    const { gh, calls } = fakeGh(twoOpen(), (args, push) => {
      if (args[3] === `query=${REPLY_MUTATION}`) push(PUSHED);
      return ran('{}');
    });
    const result = await resolve(gh, 5, [handoff], { dryRun: false });
    expect(result.handedOff).toEqual([]);
    expect(result.findings.map((finding) => finding.code)).toEqual(['X_PR_THREADS_TSV_INVALID']);
    expect(result.findings[0]?.cause).toContain(PUSHED);
    expect(result.findings[0]?.cause).toContain('PRRT_1 replied, still open');
    expect(mutations(calls).map((args) => args[3])).toEqual([`query=${REPLY_MUTATION}`]);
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
