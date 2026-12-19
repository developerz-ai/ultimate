// `x verify merge`: n CI parts → one gate verdict. Every gap is a named finding, never a pass.

import { describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory API; mkdtemp/rm own the fixture directory.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
// why: Bun exposes no tmpdir(); only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { verifyCommand } from './cmd-verify';
import { encodeCoverage, mergeCoverage } from './coverage-lcov';
import { renderJson } from './output';
import { parseArgs } from './parse';
import { SPECS } from './registry';
import { thrownBy } from './thrown-by-fixture';
import type { VerifyPart } from './verify-merge';
import { mergeParts, parsePart, VerifyMergeInputError } from './verify-merge';
import { corpusHash, shardFiles } from './verify-shard';

const DECLARED = ['lint', 'unit', 'live'];
const FILES = ['a.test.ts', 'b.test.ts', 'c.test.ts'];

const unitShard = (index: number, total: number, ran: number, files = FILES) => ({
  name: 'unit',
  ok: true,
  durationMs: 10 * index,
  skipped: false,
  findings: [],
  tests: { ran, skipped: 0 },
  shard: shardFiles(files, { index, total }),
});

const whole = (name: string, ok = true) => ({
  name,
  ok,
  durationMs: 5,
  skipped: false,
  findings: ok ? [] : [{ code: 'X_LINT', cause: 'bad', fix: 'x fix' }],
});

const part = (file: string, steps: VerifyPart['steps'], durationMs = 100): VerifyPart => ({
  file,
  durationMs,
  steps,
});

const codes = (result: ReturnType<typeof mergeParts>): string[] =>
  (result.steps ?? []).flatMap((step) => step.findings.map((finding) => finding.code));

describe('unit · x verify merge refuses an incomplete gate', () => {
  test('a missing shard is named, and the verdict is red', () => {
    const result = mergeParts(
      [
        part('static.json', [whole('lint'), whole('live')]),
        part('u1.json', [unitShard(1, 3, 4)]),
        part('u3.json', [unitShard(3, 3, 2)]),
      ],
      undefined,
      DECLARED,
    );
    expect(result.ok).toBe(false);
    const unit = result.steps?.find((step) => step.name === 'unit');
    const [missing] = unit?.findings ?? [];
    expect(missing?.cause).toStartWith('step "unit" is missing shard(s) 2/3');
    expect(result.exitCode).toBe(1);
  });

  // GitHub can fail to acquire a hosted runner: the job is `cancelled` with no steps, uploads
  // nothing, and the merge must not read like a shard that ran and died.
  test('a shard or a step whose document never arrived says so, and is re-run rather than debugged', () => {
    const result = mergeParts(
      [part('u1.json', [unitShard(1, 3, 4)]), part('u3.json', [unitShard(3, 3, 2)])],
      undefined,
      DECLARED,
      { command: 'bun run verify' },
    );
    const absent = (result.steps ?? []).flatMap((step) => step.findings);
    // The gate step name moved off `at` (a path an agent can open) onto `meta.step` — the
    // same carrier `X_VERIFY_STEP_TIMEOUT` already uses (`verify-stalled.ts:180-197`).
    expect(absent.map((finding) => finding.meta?.['step'])).toEqual(['lint', 'unit', 'live']);
    for (const finding of absent) {
      expect(finding.code).toBe('X_VERIFY_MERGE_INCOMPLETE');
      expect(finding.cause).toContain('never ran or never uploaded');
      expect(finding.cause).toContain('not a failure it reported');
      expect(finding.fix).toStartWith('bun run verify merge parts/*.json --json');
      expect(finding.fix).toContain('gh run rerun <run-id> --failed');
      // The step name is on `meta.step`, and `at` is NOT a gate step name any more — its
      // absence is the second assertion: the old shape cannot come back across a field.
      expect(finding.at).toBeUndefined();
      expect(finding.meta?.['step']).toBeDefined();
    }
  });

  test('a part that reported red is not said to have never arrived', () => {
    const red = { ...unitShard(2, 2, 1), ok: false, findings: whole('lint', false).findings };
    const result = mergeParts(
      [
        part('s.json', [whole('lint'), whole('live')]),
        part('u1.json', [unitShard(1, 2, 2)]),
        part('u2.json', [red]),
      ],
      undefined,
      DECLARED,
    );
    expect(result.ok).toBe(false);
    const causes = (result.steps ?? []).flatMap((step) => step.findings.map((f) => f.cause));
    expect(causes).toEqual(['bad']);
  });

  test('a step no part ran is named', () => {
    const result = mergeParts(
      [part('only-lint.json', [whole('lint')]), part('u.json', [unitShard(1, 1, 3)])],
      undefined,
      DECLARED,
    );
    expect(result.ok).toBe(false);
    expect(result.steps?.find((s) => s.name === 'live')?.findings[0]?.cause).toStartWith(
      'step "live" is in no part',
    );
  });

  test('shards of two different corpora, or a shard twice, are refused', () => {
    const drifted = mergeParts(
      [
        part('s.json', [whole('lint'), whole('live')]),
        part('u1.json', [unitShard(1, 2, 2)]),
        part('u2.json', [unitShard(2, 2, 1, [...FILES, 'd.test.ts'])]),
      ],
      undefined,
      DECLARED,
    );
    expect(drifted.ok).toBe(false);
    expect(codes(drifted)).toContain('X_VERIFY_MERGE_INCOMPLETE');
    const doubled = mergeParts(
      [
        part('s.json', [whole('lint'), whole('live')]),
        part('u1.json', [unitShard(1, 2, 2)]),
        part('u1b.json', [unitShard(1, 2, 2)]),
        part('u2.json', [unitShard(2, 2, 1)]),
      ],
      undefined,
      DECLARED,
    );
    expect(doubled.ok).toBe(false);
    expect(doubled.steps?.find((s) => s.name === 'unit')?.findings[0]?.cause).toContain(
      'shard(s) 1 more than once',
    );
  });

  test('the zero-tests floor applies to the SUMMED counts the shards deferred', () => {
    const parts = [
      part('s.json', [whole('lint'), whole('live')]),
      part('u1.json', [unitShard(1, 2, 0)]),
      part('u2.json', [unitShard(2, 2, 0)]),
    ];
    const floored = mergeParts(parts, { steps: ['unit'], problems: [] }, DECLARED);
    expect(floored.ok).toBe(false);
    expect(codes(floored)).toContain('X_VERIFY_SUITE_VANISHED');
    // No floor is strict (32.0.0): a split suite that ran nothing is red, never a pass.
    const bare = mergeParts(parts, undefined, DECLARED);
    expect(bare.ok).toBe(false);
    expect(codes(bare)).toContain('X_VERIFY_STRICT_UNRUN');
    // A written why: a skip, still not a pass.
    const excused = mergeParts(
      parts,
      { steps: [], skip: { unit: 'no suite yet' }, problems: [] },
      DECLARED,
    );
    expect(excused.ok).toBe(true);
    expect(excused.steps?.find((s) => s.name === 'unit')?.skipped).toBe(true);
  });

  test('a red step in any part is red in the merge, with its findings kept', () => {
    const result = mergeParts(
      [part('s.json', [whole('lint', false), whole('live')]), part('u.json', [unitShard(1, 1, 3)])],
      undefined,
      DECLARED,
    );
    expect(result.ok).toBe(false);
    expect(codes(result)).toEqual(['X_LINT']);
  });
});

describe('unit · x verify merge — the green path', () => {
  test('every step once, every shard once: a gate verdict, summed counts, no notAGateRun', () => {
    const result = mergeParts(
      [
        part('s.json', [whole('lint'), whole('live')], 50),
        part('u1.json', [unitShard(1, 2, 4)], 120),
        part('u2.json', [unitShard(2, 2, 3)], 90),
      ],
      undefined,
      DECLARED,
    );
    expect(result.ok).toBe(true);
    expect(result.steps?.map((s) => s.name)).toEqual(DECLARED);
    expect(result.steps?.find((s) => s.name === 'unit')?.tests).toEqual({ ran: 7, skipped: 0 });
    const data = result.data as Record<string, unknown>;
    expect(data['notAGateRun']).toBeUndefined();
    expect(data['durationMs']).toBe(120);
    expect(result.summary).toContain('merged 3 part(s)');
  });
});

describe('unit · reading a part', () => {
  test('anything but an x verify --json document is X_VERIFY_MERGE_INPUT, naming the file', () => {
    expect(thrownBy(() => parsePart('a.json', '')).code).toBe('X_VERIFY_MERGE_INPUT');
    expect(thrownBy(() => parsePart('a.json', 'not json')).code).toBe('X_VERIFY_MERGE_INPUT');
    expect(thrownBy(() => parsePart('a.json', '{"command":"build"}')).code).toBe(
      'X_VERIFY_MERGE_INPUT',
    );
    // Declared beside the reader that raises it, never in a file split off for size.
    expect(() => parsePart('a.json', '')).toThrow(VerifyMergeInputError);
  });

  test('a refusal and a gap are spelled for the entry that raised them', () => {
    // `x verify` answers X_NOT_IN_APP at the framework root, so its own entry passes its spelling.
    expect(thrownBy(() => parsePart('a.json', '')).fix).toStartWith('x verify --only unit --json');
    const atRoot = thrownBy(() => parsePart('a.json', '', 'bun run verify'));
    expect(atRoot.code).toBe('X_VERIFY_MERGE_INPUT');
    expect(atRoot.fix).toStartWith('bun run verify --only unit --json > part.json');
    expect(atRoot.cause).toStartWith('bun run verify merge: a.json');
    const merged = mergeParts([part('a.json', [whole('lint')])], undefined, DECLARED, {
      command: 'bun run verify',
    });
    const gaps = merged.steps?.flatMap((step) => step.findings) ?? [];
    expect(gaps.length).toBeGreaterThan(0);
    for (const gap of gaps) expect(gap.fix).toStartWith('bun run verify merge parts/*.json');
    const inApp = mergeParts([part('a.json', [whole('lint')])], undefined, DECLARED);
    expect(inApp.steps?.[1]?.findings[0]?.fix).toStartWith('x verify merge parts/*.json');
  });

  test('coverage a part carries is decoded, and anything that is not a map is refused', () => {
    const doc = (coverage: unknown): string =>
      JSON.stringify({ command: 'verify', steps: [], data: { coverage } });
    const read = parsePart(
      'p.json',
      doc({ unit: { facts: { 'a.ts': { h: '1-2', m: '4', f: [2, 1] } } } }),
    );
    expect(read.coverage).toEqual({
      unit: { 'a.ts': { hit: [1, 2], miss: [4], funcsFound: 2, funcsHit: 1 } },
    });
    expect(parsePart('p.json', doc(undefined)).coverage).toBeUndefined();
    // A part that judged its own floor carries its numbers — nothing to fold, nothing refused.
    expect(parsePart('p.json', doc({ unit: { lines: 96, funcs: 95, files: 3 } })).coverage).toBe(
      undefined,
    );
    const bad = thrownBy(() => parsePart('p.json', doc({ unit: { facts: { 'a.ts': 7 } } })));
    expect(bad.code).toBe('X_VERIFY_MERGE_INPUT');
    expect(bad.cause).toContain('carries coverage for "unit"');
  });

  test('a shard that only mounted an island never drops the misses of one that loaded it', () => {
    const doc = (facts: unknown): string =>
      JSON.stringify({ command: 'verify', steps: [], data: { coverage: { unit: { facts } } } });
    // Shard A only mounted the island: the chunk's map names lines 2 and 6, and both ran.
    const mounted = encodeCoverage({
      'x.island.tsx': { hit: [2, 6], miss: [], funcsFound: 0, funcsHit: 0, chunkOnly: true },
    });
    // Shard B loaded the source directly: line 6 missed, and 9 and 12 — lines no map names.
    const loaded = encodeCoverage({
      'x.island.tsx': { hit: [1, 2], miss: [6, 9, 12], funcsFound: 3, funcsHit: 1 },
    });
    const a = parsePart('a.json', doc(mounted)).coverage?.['unit'];
    const b = parsePart('b.json', doc(loaded)).coverage?.['unit'];
    if (a === undefined || b === undefined) expect.unreachable('both parts carry unit facts');
    // Either order: the direct line set wins, and the chunk only turns its misses into hits.
    for (const maps of [
      [a, b],
      [b, a],
    ]) {
      expect(mergeCoverage(maps)['x.island.tsx']).toEqual({
        hit: [1, 2, 6],
        miss: [9, 12],
        funcsFound: 3,
        funcsHit: 1,
      });
    }
  });

  test('errors outside any test are summed across shards with the counts', () => {
    const shard = (index: number, errors?: number) => ({
      ...unitShard(index, 2, 3),
      tests: { ran: 3, skipped: 0, ...(errors === undefined ? {} : { errors }) },
    });
    const sum = (a?: number, b?: number) =>
      mergeParts([part('a', [shard(1, a)]), part('b', [shard(2, b)])], undefined, ['unit'])
        .steps?.[0]?.tests;
    expect(sum(1, 2)).toEqual({ ran: 6, skipped: 0, errors: 3 });
    expect(sum()).toEqual({ ran: 6, skipped: 0 });
  });

  test('the LAST line is the document — an older scaffold’s bin/check --json prints the build first', () => {
    const doc = renderJson({
      ok: true,
      command: 'verify',
      summary: 's',
      steps: [{ name: 'lint', ok: true, durationMs: 3, findings: [] }],
      data: { durationMs: 3 },
    });
    const read = parsePart('p.json', `{"command":"build","ok":true}\n${doc}\n`);
    expect(read.steps.map((s) => s.name)).toEqual(['lint']);
    expect(read.durationMs).toBe(3);
  });

  test('the command: no part is refused, a missing file is refused, parts merge', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'x-merge-'));
    try {
      writeFileSync(join(dir, 'app.config.ts'), "export const config = { name: 'fixture-app' };\n");
      const ctx = (argv: string[]) =>
        ({
          cwd: dir,
          args: parseArgs(['verify', ...argv], SPECS),
          env: {},
          runner: async () => expect.unreachable('merge spawns nothing'),
        }) as unknown as Parameters<typeof verifyCommand.run>[0];
      expect((await verifyCommand.run(ctx(['merge'])).catch((e) => e)).code).toBe('X_CLI_BAD_FLAG');
      expect((await verifyCommand.run(ctx(['merge', 'gone.json'])).catch((e) => e)).code).toBe(
        'X_VERIFY_MERGE_INPUT',
      );
      writeFileSync(
        join(dir, 'p.json'),
        renderJson({ ok: true, command: 'verify', summary: 's', steps: [], data: {} }),
      );
      const merged = await verifyCommand.run(ctx(['merge', 'p.json']));
      // One empty part is not the gate: every declared step is missing.
      expect(merged.ok).toBe(false);
      expect(merged.steps?.every((step) => !step.ok)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('unit · the shards partition the corpus they hashed', () => {
  const CORPUS = ['a.test.ts', 'b.test.ts', 'c.test.ts', 'd.test.ts'];
  /** A shard that hashed the whole corpus and ran `files` — what two shard modes can disagree on. */
  const sliced = (index: number, files: readonly string[]) => ({
    name: 'unit',
    ok: true,
    durationMs: 1,
    skipped: false,
    findings: [],
    tests: { ran: Math.max(files.length, 1), skipped: 0 },
    shard: { index, total: 2, corpusHash: corpusHash(CORPUS), files },
  });
  const merge = (one: readonly string[], two: readonly string[]) =>
    mergeParts([part('u1', [sliced(1, one)]), part('u2', [sliced(2, two)])], undefined, ['unit']);

  // Shard 1/2 round-robin and 2/2 with `--timings` agree on the corpus and not on the split: one
  // file ran twice and another ran nowhere, and every per-shard check was green.
  test('a file in no shard, or in two, is a named gap', () => {
    const overlap = merge(['a.test.ts', 'c.test.ts'], ['a.test.ts', 'c.test.ts']);
    expect(overlap.ok).toBe(false);
    const causes = overlap.steps?.[0]?.findings.map((finding) => finding.cause).join('\n') ?? '';
    // The doubled files by name; the missing ones only by count — a part carries the corpus's
    // hash, not the corpus.
    expect(causes).toContain('ran a.test.ts, c.test.ts in more than one shard');
    expect(causes).toContain('ran in no shard');
    expect(merge(['a.test.ts', 'c.test.ts'], ['b.test.ts', 'c.test.ts', 'd.test.ts']).ok).toBe(
      false,
    );
  });

  test('shards that ran no files at all cannot add up to a corpus', () => {
    expect(merge([], []).ok).toBe(false);
  });

  test('an exact partition is green', () => {
    expect(merge(['a.test.ts', 'c.test.ts'], ['b.test.ts', 'd.test.ts']).ok).toBe(true);
  });
});

describe('unit · a part step is read against its shape, not cast', () => {
  const doc = (step: Record<string, unknown>): string =>
    JSON.stringify({ command: 'verify', steps: [{ name: 'lint', ok: true, ...step }], data: {} });

  test('findings that are not findings, or a durationMs that is not a number, are refused', () => {
    for (const step of [
      { durationMs: 1, findings: [null] },
      { durationMs: 1, findings: [{ code: 'X_LINT' }] },
      { durationMs: 1 },
      { durationMs: '1', findings: [] },
      { findings: [] },
      { durationMs: 1, findings: [], shard: { index: 1, total: 2, corpusHash: 'h' } },
    ]) {
      const refusal = thrownBy(() => parsePart('p.json', doc(step)));
      expect([JSON.stringify(step), refusal.code]).toEqual([
        JSON.stringify(step),
        'X_VERIFY_MERGE_INPUT',
      ]);
    }
  });

  test('warnings that are not a list of text are refused', () => {
    for (const warnings of ['a.ts', [1], [null]]) {
      const refusal = thrownBy(() =>
        parsePart('p.json', doc({ durationMs: 1, findings: [], warnings })),
      );
      expect(refusal.code).toBe('X_VERIFY_MERGE_INPUT');
    }
  });

  // A part's warnings survive the merge: `filesize` runs in one CI part, and the verdict document
  // is the one a reader opens.
  test("warnings are read, and the merged step carries every part's, once each", () => {
    const read = parsePart('p.json', doc({ durationMs: 1, findings: [], warnings: ['a.ts'] }));
    expect(read.steps[0]?.warnings).toEqual(['a.ts']);
    const merged = mergeParts(
      [
        part('a.json', [
          { ...unitShard(1, 2, 1), warnings: ['a.ts', 'b.ts'] },
          whole('lint'),
          whole('live'),
        ]),
        part('b.json', [{ ...unitShard(2, 2, 1), warnings: ['b.ts', 'c.ts'] }]),
      ],
      undefined,
      DECLARED,
    );
    const unit = merged.steps?.find((step) => step.name === 'unit');
    expect(unit?.warnings).toEqual(['a.ts', 'b.ts', 'c.ts']);
    expect(unit?.ok).toBe(true);
    expect(merged.steps?.find((step) => step.name === 'lint')?.warnings).toBeUndefined();
  });

  test('a well-formed step still reads', () => {
    const read = parsePart('p.json', doc({ durationMs: 2, findings: [] }));
    expect(read.steps.map((step) => step.durationMs)).toEqual([2]);
  });
});

// `ci.yml`'s shape since 2026-11-05: each of three unit parts runs `--only unit,contract,job
// --shard i/3`, so ONE document carries a slice of three steps, and a suite with fewer files than
// shards leaves one slice empty. Each step is still folded on its own.
describe('unit · three parts, each a slice of unit, contract and job', () => {
  const UNIT = ['u1.test.ts', 'u2.test.ts', 'u3.test.ts', 'u4.test.ts'];
  const CONTRACT = ['a.contract.test.ts', 'b.contract.test.ts'];
  const JOB = ['a.job.test.ts', 'b.job.test.ts', 'c.job.test.ts', 'd.job.test.ts'];
  const slice = (name: string, files: readonly string[], index: number) => {
    const shard = shardFiles(files, { index, total: 3 });
    return {
      name,
      ok: true,
      durationMs: 1,
      skipped: false,
      findings: [],
      tests: { ran: shard.files.length, skipped: 0 },
      shard,
    };
  };
  const shardPart = (index: number, steps = ['unit', 'contract', 'job']) =>
    part(
      `unit-${String(index)}.json`,
      steps.map((name) =>
        slice(name, name === 'unit' ? UNIT : name === 'contract' ? CONTRACT : JOB, index),
      ),
    );
  const STEPS = ['lint', 'unit', 'contract', 'job', 'e2e'];
  const rest = part('e2e.json', [whole('lint'), whole('e2e')]);

  test('every step whole, its counts summed, though contract has an empty third slice', () => {
    const result = mergeParts([rest, shardPart(1), shardPart(2), shardPart(3)], undefined, STEPS);
    expect(codes(result)).toEqual([]);
    expect(result.ok).toBe(true);
    const tests = (name: string) => result.steps?.find((step) => step.name === name)?.tests;
    expect([tests('unit'), tests('contract'), tests('job')]).toEqual([
      { ran: 4, skipped: 0 },
      { ran: 2, skipped: 0 },
      { ran: 4, skipped: 0 },
    ]);
  });

  test('a part that dropped one step’s slice reddens that step alone, naming the shard', () => {
    const result = mergeParts(
      [rest, shardPart(1), shardPart(2), shardPart(3, ['unit', 'contract'])],
      undefined,
      STEPS,
    );
    expect(result.ok).toBe(false);
    expect((result.data as { failed: string[] }).failed).toEqual(['job']);
    const job = result.steps?.find((step) => step.name === 'job');
    expect(job?.findings[0]?.cause).toStartWith('step "job" is missing shard(s) 3/3');
  });
});
