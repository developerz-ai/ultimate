// `flake-hunt-registered.ts` over the real `bun test`: every name a file registers, computed ones and
// skipped ones too, with no test and no hook run, and no answer from a file that did not load.

import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { tempTrees } from '../packages/testing/src/temp-tree';
import { namesIn, registeredTests } from './flake-hunt-registered';
import { issueFailures } from './lib/issue-text';
import { REPO_SCAN_TIMEOUT_MS, run } from './lib/run';

setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

const trees = tempTrees();
afterAll(() => trees.dispose());

const listing = async (source: string) => {
  const root = await trees.make('flake-hunt-registered-');
  await Bun.write(`${root}/a.test.ts`, source);
  return { root, names: await registeredTests('a.test.ts', root) };
};

describe('unit · flake-hunt · the tests a file registers', () => {
  test('names as a (fail) line prints them, and nothing of the file ran', async () => {
    const { root, names } = await listing(`
import { beforeAll, describe, test } from 'bun:test';
const ran = (what: string) => Bun.write(\`\${import.meta.dir}/ran\`, what);
beforeAll(() => ran('hook'));
describe('a & "b" <c>', () => {
  describe('inner', () => test("it's > nested", () => ran('test')));
  for (const n of ['x', 'y']) test(\`computed \${n}\`, () => ran('test'));
});
describe.skip('skipped', () => test('in it', () => {}));
`);
    expect(names).toEqual([
      'a & "b" <c> > inner > it\'s > nested',
      'a & "b" <c> > computed x',
      'a & "b" <c> > computed y',
      'skipped > in it',
    ]);
    expect(await Bun.file(`${root}/ran`).exists()).toBe(false);
  });

  test('the same names Bun gives a failure', async () => {
    const source = `import { describe, test } from 'bun:test';
describe('a & "b" <c>', () => test("it's > nested", () => { throw new TypeError('x'); }));`;
    const { root, names } = await listing(source);
    const failed = await run(['bun', 'test', './a.test.ts'], { cwd: root });
    expect(failed.output).toContain(`(fail) ${names?.[0]}`);
  });

  test('a name that holds a credential is the one the hunt filed, cut the same way', async () => {
    const known = 'known-secret-of-this-process';
    const before = Bun.env['TEST_HUNT_TOKEN'];
    Bun.env['TEST_HUNT_TOKEN'] = known;
    try {
      const source = `import { test } from 'bun:test';
test('dials postgres://app:hunter2-long@db.test/a', () => { throw new TypeError('x'); });
test('sends ${known} on', () => { throw new TypeError('x'); });`;
      const { root, names } = await listing(source);
      const failed = await run(['bun', 'test', './a.test.ts'], { cwd: root });
      const filed = issueFailures(failed.output).map((one) => one.test);

      expect(filed).toHaveLength(2);
      expect(names).toEqual(filed);
      expect(filed.join()).not.toContain('hunter2-long');
      expect(filed.join()).not.toContain(known);
    } finally {
      if (before === undefined) delete Bun.env['TEST_HUNT_TOKEN'];
      else Bun.env['TEST_HUNT_TOKEN'] = before;
    }
  });

  test('a file that throws while it loads, or in a describe, gives no answer', async () => {
    const head = "import { describe, test } from 'bun:test';\ntest('kept', () => {});\n";
    expect((await listing(`${head}throw new TypeError('load');`)).names).toBeUndefined();
    const inDescribe = `${head}describe('two', () => { throw new TypeError('body'); });`;
    expect((await listing(inDescribe)).names).toBeUndefined();
  });

  test('it is loaded without the token of the job', async () => {
    const before = Bun.env['GH_TOKEN'];
    Bun.env['GH_TOKEN'] = 'token-of-the-job';
    try {
      const { names } = await listing(
        "import { test } from 'bun:test';\ntest('token ' + (Bun.env.GH_TOKEN ?? 'none'), () => {});",
      );
      expect(names).toEqual(['token none']);
    } finally {
      if (before === undefined) delete Bun.env['GH_TOKEN'];
      else Bun.env['GH_TOKEN'] = before;
    }
  });

  // `failures="0"` is written first: a report cut after it read as a file that holds no test.
  test('a report that never closed is no report, wherever it was cut', () => {
    const whole =
      '<testsuites name="bun test" tests="2" failures="0">\n  <testcase name="a" />\n  <testcase name="b" />\n</testsuites>\n';
    expect(namesIn(whole)).toEqual(['a', 'b']);
    for (const mark of ['">', '"a" />', '"b" />', '</testsuites'])
      expect(namesIn(whole.slice(0, whole.indexOf(mark) + mark.length))).toBeUndefined();
    // Closed, and short of what it says it holds.
    expect(namesIn(whole.replace('  <testcase name="b" />\n', ''))).toBeUndefined();
  });
});
