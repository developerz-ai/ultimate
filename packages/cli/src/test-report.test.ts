// The report of a run that is several `bun test` processes: everything they wrote, by the real runner.

import { afterAll, describe, expect, test } from 'bun:test';
import { utimes } from 'node:fs/promises'; // why: Bun sets no file's time.
import { join } from 'node:path'; // why: Bun exposes no path-join primitive.
import { tempTrees } from '@ultimat3/testing';
import { exec, type Runner } from './exec';
import { joinJunit, withWholeReports } from './test-report';
import { runShards } from './test-shards';
import { junitDurations } from './test-timings';

const trees = tempTrees();
afterAll(() => trees.dispose());

const suite = (name: string, of: string): string =>
  `import { expect, test } from 'bun:test';\nimport { ${of} } from './${of}';\ntest('${name}', () => {\n  expect(${of}()).toBe(2);\n});\n`;

/** A selection no single process may run: one suite that shares a pool and one that never does. */
async function mixed(): Promise<string> {
  const root = trees.make('test-report-');
  await Bun.write(join(root, 'two.ts'), 'export const two = () => 2;\n');
  await Bun.write(join(root, 'one.ts'), 'export const one = () => 1;\n');
  await Bun.write(join(root, 'a.test.ts'), suite('a <b> & c', 'two'));
  await Bun.write(join(root, 'd.live.test.ts'), suite('live', 'one'));
  return root;
}

const run = (root: string, passthrough: readonly string[]) =>
  runShards({
    root,
    runner: exec,
    env: Bun.env,
    workers: 2,
    files: ['a.test.ts', 'd.live.test.ts'].map((path) => ({ path, bytes: 1 })),
    passthrough,
  });

const attributesOf = (xml: string): string => /<testsuites ([^>]*)>/.exec(xml)?.[1] ?? '';

describe('unit · the report of a run that is split', () => {
  test.each([
    ['one word', ['--reporter-outfile=junit.xml']],
    ['two', ['--reporter-outfile', 'junit.xml']],
  ])(
    'a junit report holds every process`s suites and their sums, its path in %s',
    async (_as, outfile) => {
      const root = await mixed();
      const result = await run(root, ['--reporter=junit', ...outfile]);
      expect(result.ok).toBe(false);
      const xml = await Bun.file(join(root, 'junit.xml')).text();
      expect(Object.keys(junitDurations(xml))).toEqual(['a.test.ts', 'd.live.test.ts']);
      expect(attributesOf(xml)).toStartWith(
        'name="bun test" tests="2" assertions="2" failures="1" skipped="0" time="0.',
      );
      expect(xml.match(/<\/?testsuites\b/g)).toHaveLength(2);
      expect(xml).toContain('a &lt;b&gt; &amp; c');
      expect(xml.match(/<failure /g)).toHaveLength(1);
    },
    60_000,
  );

  test('an lcov file holds every process`s records', async () => {
    const root = await mixed();
    await run(root, ['--coverage', '--coverage-reporter=lcov', '--coverage-dir', 'out']);
    const lcov = await Bun.file(join(root, 'out/lcov.info')).text();
    expect(lcov.match(/^SF:.*/gm)).toEqual(['SF:two.ts', 'SF:one.ts']);
  }, 60_000);
});

/** A process for each of `written`: what it leaves at `path`, or nothing where it died first. */
const writes = (path: string, written: readonly (string | undefined)[]): Runner => {
  const left = [...written];
  return async (command) => {
    const text = left.shift();
    if (text !== undefined) await Bun.write(path, text);
    return { command, code: 0, ok: true, stdout: '', stderr: '', durationMs: 1 };
  };
};

const report = (file: string, tests: number, time: string): string =>
  `<?xml version="1.0"?>\n<testsuites name="bun test" tests="${String(tests)}" time="${time}">\n  <testsuite file="${file}" time="1"/>\n</testsuites>\n`;

describe('unit · one process after another', () => {
  const after = async (held: string | undefined, written: readonly (string | undefined)[]) => {
    const root = trees.make('test-report-');
    const path = join(root, 'j.xml');
    if (held !== undefined) await Bun.write(path, held);
    const runner = withWholeReports(writes(path, written), root, ['--reporter-outfile=j.xml']);
    for (const _ of written) await runner(['bun', 'test'], { cwd: root });
    return Bun.file(path).text();
  };

  test('one that dies before its report takes nothing away, and adds nothing', async () => {
    const [a, b] = [report('a', 1, '0.1'), report('b', 2, '0.2')];
    const both = `<?xml version="1.0"?>\n<testsuites name="bun test" tests="3" time="0.3">\n  <testsuite file="a" time="1"/>\n  <testsuite file="b" time="1"/>\n</testsuites>\n`;
    expect(await after(undefined, [a, undefined, b])).toBe(both);
    expect(await after(undefined, [a, b, undefined])).toBe(both);
  });

  test('a report of an earlier run is no part of this one', async () => {
    const [old, a] = [report('old', 9, '9'), report('a', 1, '0.1')];
    expect(await after(old, [undefined, a])).toBe(a);
  });

  // Coverage holds no time: the same lines give the same text, run after run.
  test('what a process wrote counts, also where an earlier run left the same', async () => {
    const root = trees.make('test-report-');
    const path = join(root, 'coverage/lcov.info');
    await Bun.write(path, 'SF:a\n');
    const long = new Date('2020-01-01T00:00:00Z');
    await utimes(path, long, long);
    const runner = withWholeReports(writes(path, ['SF:a\n', 'SF:b\n']), root, ['--coverage']);
    for (const _ of [1, 2]) await runner(['bun', 'test'], { cwd: root });
    expect(await Bun.file(path).text()).toBe('SF:a\nSF:b\n');
  });

  test('one process`s report, and a file that is no junit, are left as they were written', async () => {
    const a = report('a', 1, '0.1');
    expect(await after(undefined, [a])).toBe(a);
    expect(await after(undefined, [a, 'not ok 1'])).toBe('not ok 1');
    expect(joinJunit([])).toBeUndefined();
  });

  test('a run that asks for no file is handed its runner back', () => {
    const runner = writes('', []);
    expect(withWholeReports(runner, '/', ['--bail'])).toBe(runner);
  });
});
