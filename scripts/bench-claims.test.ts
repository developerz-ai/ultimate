// The gate rule that keeps `scripts/bench/results/README.md`'s realtime capacity figures equal to the committed bench
// results. Every negative case is a FIXTURE — a fake claim over fake prose — never an edit to the
// real claims page or to a result file, both of which the gate reads while this suite runs.

import { afterAll, describe, expect, test } from 'bun:test';
// why: `node:` — Bun has no temporary-directory or path-join primitive of its own.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import { tempTrees } from '../packages/testing/src/temp-tree';
import {
  type BenchClaim,
  type BenchGap,
  benchClaimGaps,
  benchGapFindingFor,
  CLAIMS,
  CLAIMS_FILE,
  checkBenchClaims,
  groupDigits,
  RESULTS_10K,
  readFact,
  renderBench,
  writeBenchClaims,
} from './bench-claims';
import { restated } from './lib/bench-claims-restate';
import {
  RESULTS_FIRST_HOUR,
  RESULTS_HTTP_HOME,
  RESULTS_HTTP_QUERY,
} from './lib/bench-claims-table';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './lib/run';

const trees = tempTrees();
afterAll(() => trees.dispose());

const RESULTS = 'scripts/bench/results/fixture.json';

const claim: BenchClaim = {
  label: 'patches received',
  file: RESULTS,
  path: 'seq.received',
  format: 'count',
  pattern: /\*\*([\d,]+) patches received/,
};

const findings = (prose: string, received: unknown, claims: readonly BenchClaim[] = [claim]) =>
  checkBenchClaims({
    claims,
    prose,
    results: { [RESULTS]: { seq: { received } } },
  }).map(benchGapFindingFor);

const PROSE = 'all 10,000 reconnected: **1,666,882 patches received, 0 gaps**';

describe('unit · a figure the results no longer support', () => {
  test('is refused, and the fix is the command that writes what was measured', () => {
    const found = findings(PROSE, 1_666_883);

    expect(found).toHaveLength(1);
    expect(found[0]?.code).toBe('X_BENCH_CLAIM_STALE');
    expect(found[0]?.cause).toContain('1,666,882');
    expect(found[0]?.cause).toContain('1,666,883');
    expect(found[0]?.fix).toStartWith('bun run scripts/bench-claims.ts --write');
    expect(found[0]?.at).toBe(CLAIMS_FILE);
  });

  test('passes when prose and result agree', () => {
    expect(findings(PROSE, 1_666_882)).toEqual([]);
  });
});

describe('unit · what a result says stays out of the command to paste', () => {
  // A version or a processor with a line break in it ended the comment, and its second line ran.
  test('a value of two lines leaves the fix of every kind of finding on one', () => {
    const box: BenchClaim = { ...claim, format: 'text', pattern: /on ([^,]+),/ };
    const found = [
      ...findings('on 1.0.0, today', '1.0.1\ntouch /tmp/ran', [box]),
      ...findings('on nothing', '1.0.1\ntouch /tmp/ran', [box]),
    ];
    expect(found).toHaveLength(2);
    for (const { fix } of found) {
      expect(fix).not.toContain('\n');
      expect(fix).not.toContain('touch');
    }
  });
});

// `--write` put one in that no pattern of the page read back, and every claim beside it was unstated.
test('unit · a prerelease written into a page is read back, with every figure beside it', async () => {
  const read = (page: string, { pattern }: BenchClaim): string | undefined =>
    pattern.exec(page.replace(/\s+/g, ' '))?.[1];
  const versions = CLAIMS.filter((one) => one.path === 'version');
  expect(versions).toHaveLength(2);
  for (const stated of versions) {
    const doc = stated.doc ?? CLAIMS_FILE;
    const before = await Bun.file(`${repoRoot()}/${doc}`).text();
    const after = restated(before, stated, '33.5.0-rc.1+build.5');
    expect(read(after, stated)).toBe('33.5.0-rc.1+build.5');
    for (const one of CLAIMS) {
      if (one === stated || (one.doc ?? CLAIMS_FILE) !== doc) continue;
      expect([one.label, read(after, one)]).toEqual([one.label, read(before, one)]);
    }
  }
});

describe('unit · a figure said of all five runs', () => {
  const verify: BenchClaim = {
    label: 'the first verify',
    file: RESULTS,
    path: 'spread.verify.median',
    format: 'seconds',
    pattern: /green in all five runs, median ([\d.]+)s/,
  };
  const version: BenchClaim = {
    label: 'the release measured',
    file: RESULTS,
    path: 'version',
    format: 'text',
    pattern: /`([\d.]+)` in all five runs/,
  };
  const kinds = (resolved: readonly string[], n: number) =>
    checkBenchClaims({
      claims: [verify, version],
      // Last week's figures: were the runs whole, both would be there to rewrite.
      prose: '`33.4.0` in all five runs. It is green in all five runs, median 27.6s',
      results: {
        [RESULTS]: {
          version: '33.5.0',
          runs: resolved.map((one) => ({ resolved: one })),
          spread: { verify: { min: 1, median: 20_000, n } },
        },
      },
    });
  const five = Array.from({ length: 5 }, () => '33.5.0');

  test('five green runs of one version: only the figures are stale', () => {
    expect(kinds(five, 5).map((gap) => gap.kind)).toEqual(['mismatch', 'mismatch']);
  });

  // A failed run is left out of the spread: the median of four was written under "all five".
  test('one run was red: the median of four is nothing to write there', () => {
    const [found] = kinds(five, 4);
    expect(found?.kind).toBe('partial');
    const { code, cause } = benchGapFindingFor(found as BenchGap);
    expect(code).toBe('X_BENCH_CLAIM_STALE');
    expect(cause).toContain('all five runs');
  });

  test('another version in one run, a run fewer, or none listed', () => {
    for (const resolved of [[...five.slice(1), '33.4.0'], five.slice(1), []])
      expect(kinds(resolved, 5).map((gap) => gap.kind)).toContain('partial');
  });

  // No flag to forget on a new claim: each published median of the real results is counted.
  test('a result with one run fewer leaves none of its medians standing', async () => {
    for (const file of [RESULTS_FIRST_HOUR, RESULTS_HTTP_HOME, RESULTS_HTTP_QUERY]) {
      const text = await Bun.file(join(repoRoot(), file)).text();
      const claims = CLAIMS.filter((one) => one.file === file && one.path.endsWith('.median'));
      const four = JSON.parse(text.replaceAll('"n": 5', '"n": 4')) as unknown;
      const gaps = checkBenchClaims({ claims, prose: '', results: { [file]: four } });
      expect(claims.length).toBeGreaterThan(2);
      expect(gaps.map((gap) => gap.kind)).toEqual(claims.map(() => 'partial'));
    }
  });
});

describe('unit · the rule cannot stop checking silently', () => {
  test('a claim whose sentence was reworded away is a finding, not a pass', () => {
    const found = findings('the delivery run received a great many patches', 1_666_882);

    expect(found).toHaveLength(1);
    expect(found[0]?.cause).toContain(`no sentence in ${CLAIMS_FILE} states`);
    // The measured value rides in the cause, so restoring the sentence needs no second lookup.
    expect(found[0]?.cause).toContain('measured 1,666,882');
  });

  test('a results key that moved is a finding, not agreement with undefined', () => {
    const found = findings(PROSE, 'not a number');

    expect(found).toHaveLength(1);
    expect(found[0]?.cause).toContain('carries no number at seq.received');
    expect(found[0]?.at).toBe(RESULTS);
  });
});

describe('unit · the rounding convention', () => {
  test('a duration is (ms / 1000) to one decimal — 53951ms is the 54.0s the prose states', () => {
    expect(renderBench(53_951, 'seconds')).toBe('54.0');
    expect(renderBench(105_540, 'seconds')).toBe('105.5');
    expect(renderBench(145_681, 'seconds')).toBe('145.7');
  });

  test('a prose figure rounded the other way is refused', () => {
    const seconds: BenchClaim = {
      label: 'first-delivery p50',
      file: RESULTS,
      path: 'seq.received',
      format: 'seconds',
      pattern: /p50 ([\d.]+)s/,
    };
    // 53.951s truncated rather than rounded — the reading the convention exists to rule out.
    const found = checkBenchClaims({
      claims: [seconds],
      prose: 'p50 53.9s',
      results: { [RESULTS]: { seq: { received: 53_951 } } },
    });
    expect(found).toHaveLength(1);
    expect(found[0]?.kind).toBe('mismatch');
  });

  test('a count groups every three digits, with no ICU in the answer', () => {
    expect(groupDigits(0)).toBe('0');
    expect(groupDigits(1000)).toBe('1,000');
    expect(groupDigits(156_851)).toBe('156,851');
  });

  test('a plain figure is neither grouped nor scaled', () => {
    expect(renderBench(200, 'plain')).toBe('200');
  });
});

describe('unit · reading a result', () => {
  test('a dot path that runs off the object answers undefined rather than throwing', () => {
    expect(readFact({ a: { b: 1 } }, 'a.b')).toBe(1);
    expect(readFact({ a: { b: 1 } }, 'a.b.c')).toBeUndefined();
    expect(readFact(undefined, 'a')).toBeUndefined();
  });
});

describe('unit · a file that is not there', () => {
  /**
   * The rule's own false green, in both directions. Each half used to suppress the WHOLE check:
   * a deleted results file returned `[]` before a single claim was read, and a deleted claims page
   * did the same. Deleting the bench results is a state a re-run passes through, which is exactly
   * when the committed figures are least trustworthy.
   */
  const dir = async (files: Readonly<Record<string, string>>): Promise<string> => {
    // `node:` — Bun has no temporary-directory or path-join primitive of its own.
    const root = await mkdtemp(join(tmpdir(), 'ultimate-bench-absent-'));
    for (const [path, body] of Object.entries(files)) await Bun.write(join(root, path), body);
    return root;
  };

  test('a deleted results file is unmeasured, never agreement with undefined', async () => {
    const root = await dir({ [CLAIMS_FILE]: 'p50 54.0s / p90 105.5s / max 145.7s' });
    try {
      const gaps = await benchClaimGaps(root);
      expect(gaps.length).toBe(CLAIMS.length);
      expect(gaps.every((gap) => gap.kind === 'unmeasured')).toBe(true);
      expect(benchGapFindingFor(gaps[0] as BenchGap).cause).toContain('compared against nothing');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('a deleted claims page is unstated — the results are still there to be described', async () => {
    const root = await dir({ [RESULTS_10K]: JSON.stringify({ seq: { received: 1_666_882 } }) });
    try {
      const gaps = await benchClaimGaps(root);
      expect(gaps.length).toBeGreaterThan(0);
      const patches = gaps.find((gap) => gap.claim.path === 'seq.received');
      expect(patches?.kind).toBe('unstated');
      expect(benchGapFindingFor(patches as BenchGap).cause).toContain('measured 1,666,882');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('neither file is a floor, not a silence: CLAUDE.md links the claims page', async () => {
    // A tree with no bench at all used to answer []: a green step over figures nobody checked.
    const root = await dir({ 'README.md': '# not this repo\n' });
    try {
      const gaps = await benchClaimGaps(root);
      expect(gaps.length).toBe(CLAIMS.length);
      expect(gaps.every((gap) => gap.kind === 'absent')).toBe(true);
      const finding = benchGapFindingFor(gaps[0] as BenchGap);
      expect(finding.code).toBe('X_BENCH_CLAIM_STALE');
      expect(finding.cause).toContain(CLAIMS_FILE);
      expect(finding.fix).toMatch(/^git checkout origin\/main -- /);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('unit · this repo', () => {
  /**
   * The live rule, against the real tree. Unlike the publish list this one is GREEN today — the
   * figures and the committed results already agree — so asserting it here costs nothing and makes
   * the suite fail in the same commit that moves a number in either file.
   */
  test(
    'every figure the claims page states is the figure the committed bench results carry',
    async () => {
      expect(await benchClaimGaps(repoRoot())).toEqual([]);
    },
    REPO_SCAN_TIMEOUT_MS,
  );

  test('checks every committed run, so none can drift unwatched', () => {
    // The two realtime runs, the first hour, http-hello's two targets, the big-page render, the
    // span overhead, a statement's text, the in-process request floor, and the scale ladder's four
    // (workers, fan-out, boot, the production image).
    expect(new Set(CLAIMS.map((one) => one.file)).size).toBe(14);
    expect(CLAIMS.length).toBeGreaterThan(9);
  });
});

describe('unit · a figure stated on another page (README.md, wiki/Compared.md)', () => {
  const onReadme: BenchClaim = { ...claim, doc: 'README.md' };
  const check = (readme: string, received: number) =>
    checkBenchClaims({
      claims: [onReadme],
      prose: '',
      docs: { 'README.md': readme },
      results: { [RESULTS]: { seq: { received } } },
    }).map(benchGapFindingFor);

  test('off by one is refused, and the finding names that page', () => {
    const found = check(PROSE, 1_666_883);
    expect(found.map((finding) => finding.at)).toEqual(['README.md']);
    expect(found[0]?.fix).toContain('# in README.md, ');
  });

  test('agrees when that page states the measured figure — the claims page is not read for it', () => {
    expect(check(PROSE, 1_666_882)).toEqual([]);
  });

  test('a page that no longer states it is unstated, never a pass', () => {
    expect(check('nothing here', 1_666_882)[0]?.cause).toContain('no sentence in README.md');
  });
});

describe('unit · --write', () => {
  const PAGE = 'Prose.\nIt had **1,234 patches\nreceived by 10 clients, and 1,234 elsewhere.\n';

  test('the figure is replaced where the claim reads it, across a line break, and nowhere else', () => {
    expect(restated(PAGE, claim, '5,678')).toBe(PAGE.replace('**1,234', '**5,678'));
    expect(restated('nothing of it here', claim, '5,678')).toBe('nothing of it here');
  });

  test('every claim is found on its page as it is wrapped, at the figure the checker reads', async () => {
    const lost: string[] = [];
    for (const one of CLAIMS) {
      const text = await Bun.file(join(repoRoot(), one.doc ?? CLAIMS_FILE)).text();
      const stated = one.pattern.exec(text.replace(/\s+/g, ' '))?.[1] ?? '';
      if (stated === '' || restated(text, one, stated) !== text) lost.push(one.label);
      if (restated(text, one, 'FIGURE') === text) lost.push(one.label);
    }
    expect(lost).toEqual([]);
  });

  /** Every page and result in a tree of the test's, with the first hour and `/` measured again. */
  const measuredAgain = async (over: (firstHour: string) => string) => {
    const root = await trees.make('bench-write-');
    const pages = [...new Set(CLAIMS.map((one) => one.doc ?? CLAIMS_FILE))];
    const read = (from: string, path: string) => Bun.file(join(from, path)).text();
    for (const path of new Set([...pages, ...CLAIMS.map((one) => one.file)])) {
      const text = await read(repoRoot(), path);
      const median = text.replace(/(?<="verify ms": \{[^}]*"median": )\d+/, '61234');
      const other = text.replaceAll('EPYC 9V74', 'EPYC 7763');
      const now: Record<string, string> = {
        [RESULTS_FIRST_HOUR]: over(median),
        [RESULTS_HTTP_HOME]: other,
      };
      await Bun.write(join(root, path), now[path] ?? text);
    }
    const all = async () => (await Promise.all(pages.map((page) => read(root, page)))).join('\n');
    const before = await all();
    await writeBenchClaims(root);
    return { gaps: await benchClaimGaps(root), before, after: await all() };
  };

  test('two results of two processors: each is stated beside its own, and nothing is stale', async () => {
    const { gaps, after } = await measuredAgain((text) => text);
    expect(gaps).toEqual([]);
    expect(after).toContain('runner (4-core AMD EPYC 9V74, 16 GB');
    expect(after).toContain('on a 4-core AMD EPYC 7763, 16 GB');
    expect(after).toContain('green in all five runs, median 61.2 s |');
  });

  // A kernel's own spelling: names padded with spaces, and one with a comma in it. Neither was read
  // back from the page it was written to, so the command that writes the figures ended red.
  test.each([
    ['AMD EPYC  9V74   80-Core Processor', 'AMD EPYC 9V74'],
    ['Intel Core Processor (Haswell, no TSX)', 'Intel Core Processor (Haswell, no TSX)'],
  ])('a processor the kernel calls %j is written, and read back', async (cpu, stated) => {
    const { gaps, after } = await measuredAgain((text) => text.replace(/(?<="cpu": ")[^"]+/, cpu));
    expect(gaps).toEqual([]);
    expect(after).toContain(`runner (4-core ${stated}, 16 GB`);
  });

  test('a runner that grew is another box: its cores and its memory are figures too', async () => {
    const { gaps, after } = await measuredAgain((text) =>
      text.replace(/"cores": \d+/, '"cores": 8').replace(/"memoryGb": \d+/, '"memoryGb": 32'),
    );
    expect(gaps).toEqual([]);
    expect(after).toContain('runner (8-core AMD EPYC 9V74, 32 GB');
    expect(after).toContain('on a 4-core AMD EPYC 7763, 16 GB');
  });

  // The new time stood under the release of the runs before.
  test('one run was of another release: no page is changed', async () => {
    const { gaps, before, after } = await measuredAgain((text) =>
      text.replace(/(?<="resolved": ")[^"]+/, '1.0.0'),
    );
    expect(gaps.map((gap) => gap.kind)).toContain('partial');
    expect(after).toBe(before);
  });

  test('new figures under the name of the old box are stale', () => {
    const box: BenchClaim = {
      ...claim,
      path: 'box.cpu',
      format: 'cpu',
      pattern: /4-core ([^,]+),/,
    };
    const gaps = checkBenchClaims({
      claims: [box],
      prose: 'on a 4-core AMD EPYC 7763, 16 GB',
      results: { [RESULTS]: { box: { cpu: 'AMD EPYC 9V74 80-Core Processor' } } },
    });
    expect(gaps).toEqual([
      { kind: 'mismatch', claim: box, stated: 'AMD EPYC 7763', measured: 'AMD EPYC 9V74' },
    ]);
  });
});
