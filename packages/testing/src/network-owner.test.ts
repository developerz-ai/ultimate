// A mock, an allowed host and a logged call that outlive the test which made them. Witnessed from a
// child `bun test`: the boundary between two files is a load, and no single file can cross one.

import { afterAll, beforeAll, expect, test } from 'bun:test';
// why: Bun ships no temp-directory primitive and no recursive delete.
import { mkdtempSync, rmSync } from 'node:fs';
// why: Bun exposes no tmpdir(); only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { testWarningsIn } from './test-warning';

let dir = '';
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'x-network-owner-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const KIT = JSON.stringify(join(import.meta.dir, 'index.ts'));
const HEAD = `import { afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { allowHost, mockFetch, mockJson, requestLog, resetNetwork } from ${KIT};
const status = (url: string) => fetch(url).then((r) => r.status, (e) => e.code);
`;

/** One worker runs `files` in order, as `x test` does; green or it is no witness. */
async function warningsOf(files: Readonly<Record<string, string>>): Promise<readonly string[]> {
  const run = join(dir, crypto.randomUUID());
  const preload = JSON.stringify(join(import.meta.dir, 'preload.ts'));
  await Bun.write(join(run, 'bunfig.toml'), `[test]\npreload = [${preload}, "./shared.ts"]\n`);
  await Bun.write(join(run, 'shared.ts'), files['shared.ts'] ?? '');
  const names = Object.keys(files).filter((name) => name.endsWith('.test.ts'));
  for (const name of names) await Bun.write(join(run, name), HEAD + files[name]);
  const child = Bun.spawn(['bun', 'test', ...names.map((name) => `./${name}`)], {
    cwd: run,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const output = `${await new Response(child.stdout).text()}${await new Response(child.stderr).text()}`;
  if ((await child.exited) !== 0) expect.unreachable(output);
  return testWarningsIn(output);
}

const VENDOR = `'https://vendor.test/v1'`;

test('a mock from another file, and from an earlier test, names where it was made', async () => {
  const warnings = await warningsOf({
    'a.test.ts': `test('a1', async () => { mockJson('GET https://vendor.test/*', { ok: true }); expect(await status(${VENDOR})).toBe(200); });
test('a2', async () => { expect(await status(${VENDOR})).toBe(200); });`,
    'b.test.ts': `test('b1', async () => { expect(await status(${VENDOR})).toBe(200); });`,
  });
  expect(warnings).toEqual([
    `GET https://vendor.test/v1 was answered by a mock an earlier test left, made at a.test.ts:4; run alone, this call is X_TEST_NETWORK_SEALED — fix: mockFetch('GET https://vendor.test/*', …) in the test that makes the call, or in its file's beforeEach; from the next major a mock ends with its test`,
    `GET https://vendor.test/v1 was answered by a mock an earlier test file left, made at a.test.ts:4; run alone, this call is X_TEST_NETWORK_SEALED — fix: mockFetch('GET https://vendor.test/*', …) in the test that makes the call, or in its file's beforeEach; from the next major a mock ends with its test`,
  ]);
}, 30_000);

test('a host an earlier test opened, and calls an earlier file made', async () => {
  const warnings = await warningsOf({
    'a.test.ts': `test('a1', () => { allowHost('127.0.0.1:9'); allowHost('closed.invalid'); });
test('a2', async () => { await status('https://closed.invalid/'); });`,
    'b.test.ts': `test('b1', () => { expect(requestLog().length).toBe(1); });`,
  });
  expect(warnings).toEqual([
    `closed.invalid is open because an earlier test called allowHost at a.test.ts:4, so this test left the sealed network — fix: allowHost('closed.invalid') in the test that needs the real host; from the next major it ends with its test`,
    'requestLog() answered 1 call(s) an earlier test file made, so an assertion on it can pass on requests this file never sent — fix: resetNetwork() in a beforeEach',
  ]);
}, 30_000);

test('what a file, a beforeEach, a preload or the test itself set up is nobody else’s', async () => {
  const warnings = await warningsOf({
    'shared.ts': `import { mockJson } from ${KIT};\nmockJson('https://everywhere.test/*', {});\n`,
    'a.test.ts': `beforeAll(() => { mockJson('https://file.test/*', {}); allowHost('file.invalid'); });
beforeEach(() => mockJson('https://each.test/*', {}));
for (const name of ['one', 'two']) test(name, async () => {
  mockFetch('https://own.test/', () => new Response('ok'));
  for (const host of ['file', 'each', 'own', 'everywhere']) expect(await status(\`https://\${host}.test/\`)).toBe(200);
  await status('https://file.invalid/');
  expect(requestLog().length).toBeGreaterThan(0);
});`,
    'b.test.ts': `afterEach(resetNetwork);
test('its own mock, over the one left behind', async () => {
  mockJson('https://file.test/*', {}, 201);
  expect(await status('https://file.test/')).toBe(201);
  expect(await status('https://everywhere.test/')).toBe(200);
});`,
  });
  expect(warnings).toEqual([]);
}, 30_000);

test('tests running at once own their mocks until the last of them ends', async () => {
  const warnings = await warningsOf({
    'a.test.ts': `for (const name of ['x', 'y', 'z']) test.concurrent(name, async () => {
  mockJson(\`https://\${name}.test/*\`, {});
  await Bun.sleep(name === 'x' ? 40 : 5);
  expect(await status(\`https://\${name}.test/\`)).toBe(200);
});`,
  });
  expect(warnings).toEqual([]);
}, 30_000);

test('a host the file opened stays the file’s after a test opens it again', async () => {
  const warnings = await warningsOf({
    'a.test.ts': `beforeAll(() => allowHost('file.invalid'));
test('a1', () => allowHost('file.invalid'));
test('a2', async () => { await status('https://file.invalid/'); });`,
  });
  expect(warnings).toEqual([]);
}, 30_000);
