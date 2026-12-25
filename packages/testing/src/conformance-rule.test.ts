// The line between a rule an app is told and one it is red on, over the three suites that draw it
// and a real `bun test` process: only what the RULE found is softened, never a subject that was not
// there to be asked.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { JOB_DRIVER_CHECKS } from './job-driver-checks';
import { STEP_STORE_CHECKS } from './step-store-conformance';
import { STORAGE_DRIVER_CHECKS } from './storage-conformance';
import { tempTree } from './temp-tree';
import { TEST_PROOF_ENV } from './test-proof';
import { testWarningsIn } from './test-warning';

const tree = tempTree('conformance-rule-', { inPackage: join(import.meta.dir, '..') });
afterAll(() => tree.dispose());

/** `files` as the test files of an app, in one run and that order, whose proof is the default one. */
const run = async (files: Readonly<Record<string, string>>) => {
  const paths: string[] = [];
  for (const [name, source] of Object.entries(files)) {
    paths.push(join(tree.path, name));
    await Bun.write(join(tree.path, name), source);
  }
  const child = tree.spawn([process.execPath, 'test', ...paths], {
    cwd: tree.path,
    env: { [TEST_PROOF_ENV]: 'warn', CLAUDECODE: undefined, AGENT: undefined },
    timeout: 60_000,
  });
  const [stderr] = await Promise.all([
    new Response(child.stderr).text(),
    new Response(child.stdout).text(),
    child.exited,
  ]);
  return { stderr, said: testWarningsIn(stderr) };
};

describe('a subject that cannot be built', () => {
  test('is red under every rule, a new one too, and breaks none of them', async () => {
    const suites = [
      ['jobDriverConformance', 'job-driver-conformance'],
      ['stepStoreConformance', 'step-store-conformance'],
      ['storageDriverConformance', 'storage-conformance'],
    ];
    const { stderr, said } = await run({
      'unbuilt.test.ts': `import { behavesLike } from '${import.meta.dir}/shared-examples';
${suites.map(([suite, file]) => `import { ${suite} } from '${import.meta.dir}/${file}';`).join('\n')}
const unbuilt = () => Promise.reject(new TypeError('connection refused'));
${suites.map(([suite]) => `behavesLike(${suite}, unbuilt);`).join('\n')}
`,
    });
    const checks = [...JOB_DRIVER_CHECKS, ...STEP_STORE_CHECKS, ...STORAGE_DRIVER_CHECKS];
    expect(said).toEqual([]);
    expect(stderr).toContain(` 0 pass\n ${String(checks.length)} fail\n`);
  }, 90_000);
});

describe('a subject that breaks a rule a minor added', () => {
  test('is told by a line that runs its own file again, wherever that is, and no other', async () => {
    const suite = `import { memoryStorageDriver } from '@ultimat3/storage';
import { behavesLike } from '${import.meta.dir}/shared-examples';
import { storageDriverConformance } from '${import.meta.dir}/storage-conformance';
const inner = memoryStorageDriver({ signingSecret: 's' });
`;
    // Between two that keep every rule, in one process: the file named is neither the first nor the last.
    const { said, stderr } = await run({
      'app/before.test.ts': `${suite}behavesLike(storageDriverConformance, () => inner);\n`,
      'app/a post/[id]/disk.test.ts': `${suite}const refuses = () => Promise.reject(new TypeError('InvalidRequest'));
behavesLike(storageDriverConformance, () => ({
  ...inner,
  copy: (from, to, options) => (from === to ? refuses() : inner.copy(from, to, options)),
}));
`,
      'app/then.test.ts': `${suite}behavesLike(storageDriverConformance, () => inner);\n`,
    });
    expect(stderr).toContain('across 3 files');
    expect(said).toEqual([
      expect.stringMatching(
        /^storageDriverConformance in app\/a post\/\[id\]\/disk\.test\.ts: this disk breaks "a key copied onto itself .*: InvalidRequest — fix: /,
      ),
    ]);
    expect(said[0]).toContain(
      `${TEST_PROOF_ENV}=strict bun test "./app/a post/[id]/disk.test.ts" -t 'behaves like a storage driver'   #`,
    );
  }, 90_000);
});
