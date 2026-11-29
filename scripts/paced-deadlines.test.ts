// The suites #1401 named hold their deadlines at the gate's pace: every test or hook deadline they
// declare is `paced(…)`, and none calls `setDefaultTimeout`, which outranks the `--timeout` the gate
// paces for the `job` step. A child run proves the reader itself: a deadline stretches at an
// elevated pace and is the declared number at pace 1.

import { describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory primitive and no recursive delete.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(); only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { TEST_PACE_ENV } from '../packages/core/src/test-pace';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './lib/run';

/** The files the issue cites, and the two job suites that overrode the gate's default. */
const CITED = [
  'packages/cli/src/generate-sign-in.test.ts',
  'packages/cli/src/generate-sign-in.contract.test.ts',
  'packages/cli/src/generate-sign-in-oidc.contract.test.ts',
  'packages/cli/src/generate-sign-in-runtime.contract.test.ts',
  'packages/action/src/client-scale.contract.test.ts',
  'packages/http/src/rate-limit-postgres.live.test.ts',
  'packages/cli/e2e/stream-hole-fixture.ts',
  'packages/jobs/src/queue-wake.job.test.ts',
  'packages/jobs/src/recipes.job.test.ts',
] as const;

/** A test or hook call, and where its deadline sits: `test(name, fn, ms)`, `beforeAll(fn, ms)`. */
const CALL =
  /(?<![\w$.])(?:(test|it)(?:\.(?:skip|only|todo|serial|concurrent|failing))*|(?:before|after)(?:All|Each))\s*\(/g;

const CLOSER: Readonly<Record<string, string>> = { '(': ')', '[': ']', '{': '}' };

/**
 * The top-level arguments of the call whose `(` is at `open`, each with its offset — skipping
 * strings, template literals and comments, so a `,` or `)` inside one ends nothing.
 */
function callArguments(source: string, open: number): { text: string; at: number }[] {
  const args: { text: string; at: number }[] = [];
  const stack: string[] = [];
  let from = open + 1;
  for (let i = open; i < source.length; i += 1) {
    const ch = source[i] ?? '';
    if (ch === '"' || ch === "'" || ch === '`') {
      for (i += 1; i < source.length && source[i] !== ch; i += 1) if (source[i] === '\\') i += 1;
    } else if (ch === '/' && (source[i + 1] === '/' || source[i + 1] === '*')) {
      const end = source[i + 1] === '/' ? '\n' : '*/';
      const next = source.indexOf(end, i + 2);
      i = next < 0 ? source.length : next + end.length - 1;
    } else if (CLOSER[ch] !== undefined) stack.push(CLOSER[ch]);
    else if (ch === stack.at(-1)) {
      stack.pop();
      if (stack.length === 0) {
        args.push({ text: source.slice(from, i), at: from });
        break;
      }
    } else if (ch === ',' && stack.length === 1) {
      args.push({ text: source.slice(from, i), at: from });
      from = i + 1;
    }
  }
  return args.filter((arg, index) => index < args.length - 1 || arg.text.trim() !== '');
}

/** The `*_MS` names this source declares at the gate's pace: `const NAME = paced(…)`. */
const pacedNames = (source: string): ReadonlySet<string> =>
  new Set(
    [...source.matchAll(/\bconst ([A-Z][A-Z0-9_]*_MS) = paced\(/g)].map((hit) => hit[1] ?? ''),
  );

/** `paced(…)` as the whole expression: a paced call divided or offset is no longer at the pace. */
const wholePaced = (expression: string): boolean => {
  if (!/^paced\s*\(/.test(expression)) return false;
  const args = callArguments(expression, expression.indexOf('('));
  const last = args.at(-1);
  return last !== undefined && expression.slice(last.at + last.text.length).trim() === ')';
};

/**
 * Every unpaced deadline in a source, as `line: expression`: the argument after a test's or hook's
 * callback, whatever that callback's body. A paced constant alone, or `paced(…)` whole, is paced.
 */
export function rawDeadlines(source: string): readonly string[] {
  const paced = pacedNames(source);
  const found: string[] = [];
  for (const call of source.matchAll(CALL)) {
    const args = callArguments(source, (call.index ?? 0) + call[0].length - 1);
    const deadline = args[call[1] === undefined ? 1 : 2];
    if (deadline === undefined) continue;
    const expression = deadline.text.trim();
    if (paced.has(expression) || wholePaced(expression)) continue;
    const at = deadline.at + deadline.text.indexOf(expression);
    found.push(`${String(source.slice(0, at).split('\n').length)}: ${expression}`);
  }
  return found;
}

describe('the rule, on fixtures', () => {
  test('a number or a constant as the last argument is raw; paced(…) and a string are not', () => {
    expect(rawDeadlines("test('a', async () => {\n}, 60_000);")).toEqual(['2: 60_000']);
    expect(rawDeadlines('beforeAll(() => {}, E2E_BROWSER_OPEN_MS + E2E_TAB_OPEN_MS);')).toEqual([
      '1: E2E_BROWSER_OPEN_MS + E2E_TAB_OPEN_MS',
    ]);
    expect(rawDeadlines("test('a', async () => {}, paced(60_000));")).toEqual([]);
    expect(rawDeadlines("await tx(async () => {}, 'rollback');")).toEqual([]);
  });

  // The callback's body shape is not the reader's business: the deadline is the call's argument.
  test('an expression-bodied callback is read as a block-bodied one is', () => {
    expect(rawDeadlines("test('a', () => work(), 60_000);")).toEqual(['1: 60_000']);
    expect(rawDeadlines("test('a', async () => {\n  await work();\n}, 60_000);")).toEqual([
      '3: 60_000',
    ]);
    expect(rawDeadlines('beforeAll(() => boot({ at: 1 }), RUN_MS);')).toEqual(['1: RUN_MS']);
    expect(rawDeadlines("test.skip('a', () => work('}, 1)'), BOOT_MS * 2);")).toEqual([
      '1: BOOT_MS * 2',
    ]);
    expect(rawDeadlines("test('a', () => work(), paced(60_000));")).toEqual([]);
    expect(rawDeadlines('afterEach(() => stop(), paced(1_000));')).toEqual([]);
    expect(rawDeadlines("test('a', () => work(), paced(60_000) / 1_000);")).toEqual([
      '1: paced(60_000) / 1_000',
    ]);
    // No deadline is no deadline; `.test(` on a regex is no test.
    expect(rawDeadlines("test('a', () => work());\n/x/.test(a, 1);")).toEqual([]);
  });

  test('a *_MS constant is paced only when this file declares it = paced(…)', () => {
    const call = "test(\n  'a',\n  async () => {\n  },\n  RUN_MS,\n);";
    expect(rawDeadlines(`const RUN_MS = paced(60_000);\n${call}`)).toEqual([]);
    expect(rawDeadlines(`const RUN_MS = 60_000;\n${call}`)).toEqual(['6: RUN_MS']);
    expect(rawDeadlines(call)).toEqual(['5: RUN_MS']);
  });
});

/** Every `export const NAME_MS = …;` in a source, as `NAME_MS → initializer`. */
const exportedDeadlines = (source: string): ReadonlyMap<string, string> =>
  new Map(
    [...source.matchAll(/\bexport const ([A-Z][A-Z0-9_]*_MS)\s*=\s*([^;]+);/g)].map((hit) => [
      hit[1] ?? '',
      (hit[2] ?? '').trim(),
    ]),
  );

describe('the cited suites', () => {
  // The e2e suites take these as their deadlines: a raw number here is a flat deadline in each.
  test('stream-hole-fixture.ts exports TIMEOUT_MS and WAIT_MS at the gate`s pace', async () => {
    const source = await Bun.file(
      join(repoRoot(), 'packages/cli/e2e/stream-hole-fixture.ts'),
    ).text();
    const exported = exportedDeadlines(source);
    expect([...exported.keys()]).toEqual(expect.arrayContaining(['TIMEOUT_MS', 'WAIT_MS']));
    for (const [name, initializer] of exported) expect(initializer, name).toStartWith('paced(');
  });

  for (const path of CITED) {
    test(
      `${path} declares every deadline at the gate's pace`,
      async () => {
        const source = await Bun.file(join(repoRoot(), path)).text();
        expect(rawDeadlines(source)).toEqual([]);
        expect(source).not.toContain('setDefaultTimeout(');
        expect(source).toContain('paced(');
      },
      REPO_SCAN_TIMEOUT_MS,
    );
  }
});

describe('paced(), in a real bun test run', () => {
  /** One 150 ms body under `paced(100)`: over its deadline at pace 1, inside it at pace 3. */
  const FIXTURE = `
import { test } from 'bun:test';
import { paced } from ${JSON.stringify(join(repoRoot(), 'packages/core/src/test-pace.ts'))};
test('slow', () => Bun.sleep(150), paced(100));
`;

  const runAt = async (pace: string | undefined): Promise<number> => {
    const dir = await mkdtemp(join(tmpdir(), 'x-paced-'));
    try {
      await Bun.write(join(dir, 'slow.test.ts'), FIXTURE);
      const env: Record<string, string | undefined> = { ...Bun.env, [TEST_PACE_ENV]: pace };
      if (pace === undefined) delete env[TEST_PACE_ENV];
      const child = Bun.spawn({
        cmd: [process.execPath, 'test', './slow.test.ts'],
        cwd: dir,
        env,
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 30_000,
      });
      return await child.exited;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };

  test('at pace 1 the declared deadline holds, and an elevated pace stretches it', async () => {
    expect(await runAt(undefined)).not.toBe(0);
    expect(await runAt('1')).not.toBe(0);
    expect(await runAt('3')).toBe(0);
  }, 60_000);
});
