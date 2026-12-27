// Every flag of every script is a switch or takes a value, and the script says which: read through
// `flagBool`, `flagString` or `flagList`, or declared in a `KnownFlags` with its `values`. A flag of no
// kind passed as `--x`, `--x=` and `--x=true`, and the run did something else than it was asked.

import { describe, expect, test } from 'bun:test';
import { parseScriptArgs } from './args';
import { COVERAGE_KNOWN } from './coverage-units';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './run';
import type { FlagKind } from './script-usage';
import { rawReads, usageOf } from './script-usage';
import { VERIFY_KNOWN } from './verify-args';

/** What reads the map itself: the readers, and two modules whose own list says every kind. */
const READERS = /^scripts\/lib\/(?:args|script-argv|script-usage)\.ts$/;
const DECLARED: Readonly<Record<string, { readonly names: readonly string[] }>> = {
  'scripts/lib/coverage-units.ts': COVERAGE_KNOWN,
  'scripts/lib/verify-args.ts': VERIFY_KNOWN,
};

const scripts = async () => {
  const root = repoRoot();
  const paths = [...new Bun.Glob('scripts/**/*.ts').scanSync({ cwd: root })]
    .map((path) => path.replaceAll('\\', '/'))
    .filter((path) => !path.endsWith('.test.ts') && !READERS.test(path))
    .sort();
  return Promise.all(
    paths.map(async (path) => ({ path, source: await Bun.file(`${root}/${path}`).text() })),
  );
};

/** The kinds a `names: […]` and the `values: […]` below it declare, where both are written out. */
const declaredKinds = (source: string): ReadonlyMap<string, FlagKind> => {
  const [, names = '', values = ''] =
    /\bnames: \[([^\]]*)\],\s*values: \[([^\]]*)\]/.exec(source) ?? [];
  const words = (list: string) => [...list.matchAll(/'([\w-]+)'/g)].map((match) => match[1] ?? '');
  return new Map(
    words(names).map((name) => [name, words(values).includes(name) ? 'value' : 'boolean']),
  );
};

// Each of these passed and ran: every unit in place of one, a shard with no timings, the default
// rows. Judged here and not by running them: on a regression each is minutes of suites or of a bench.
describe('unit · a declared flag is held to its kind', () => {
  test('the coverage gate and the repo gate refuse a value flag that is bare or empty', () => {
    const coverage = (line: string) => () => parseScriptArgs(line.split(' '), COVERAGE_KNOWN);
    expect(coverage('--package --all --json')).toThrow('--package takes a value');
    expect(coverage('--package time --jobs')).toThrow('--jobs takes a value');
    expect(coverage('--package time --unit-timeout=')).toThrow('--unit-timeout takes a value');
    expect(coverage('--all=true')).toThrow('--all is a boolean flag');
    expect(coverage('--package time --jobs 2')).not.toThrow();
    const verify = (line: string) => () => parseScriptArgs(line.split(' '), VERIFY_KNOWN);
    expect(verify('--only unit --shard 1/3 --timings')).toThrow('--timings takes a value');
    expect(verify('--only unit --shard 1/3 --timings t.json')).not.toThrow();
  });

  test('a switch and a value flag of three scripts that cost minutes', async () => {
    const kinds = async (path: string) => {
      const source = await Bun.file(`${repoRoot()}/${path}`).text();
      const read = usageOf(source).flags.map(({ name, kind }) => [name, kind] as const);
      return Object.fromEntries([...read, ...declaredKinds(source)]);
    };
    expect(await kinds('scripts/registry-audit.ts')).toMatchObject({ tarballs: 'boolean' });
    expect(await kinds('scripts/bench/boot-large-app.bench.ts')).toMatchObject({
      keep: 'boolean',
      reuse: 'boolean',
      runs: 'value',
    });
    expect(await kinds('scripts/bench/render-html.bench.ts')).toMatchObject({
      out: 'value',
      rows: 'value',
    });
  });
});

test(
  'repo · no script reads a flag off the map: the reader it goes through says its kind',
  async () => {
    const raw = (await scripts()).flatMap(({ path, source }) =>
      [...rawReads(source).keys()]
        .filter((name) => !DECLARED[path]?.names.includes(name))
        .map((name) => `${path}: --${name}, read it with flagBool or flagString`),
    );
    expect(raw).toEqual([]);
  },
  REPO_SCAN_TIMEOUT_MS,
);

test(
  'repo · a declared list and the reads beside it say the same kind',
  async () => {
    let compared = 0;
    const wrong = (await scripts()).flatMap(({ path, source }) => {
      const declared = declaredKinds(source);
      return usageOf(source).flags.flatMap(({ name, kind }) => {
        const said = declared.get(name);
        if (said !== undefined) compared += 1;
        return said === undefined || said === kind
          ? []
          : [`${path}: --${name} is declared ${said} and read as ${kind}`];
      });
    });
    expect(wrong).toEqual([]);
    // A pattern that stopped matching reads as a clean tree.
    expect(compared).toBeGreaterThan(15);
  },
  REPO_SCAN_TIMEOUT_MS,
);
