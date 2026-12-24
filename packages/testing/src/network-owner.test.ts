// A mock and an allowed host end with the test that made them, a logged call with its file. Witnessed from a
// child `bun test`: the boundary between two files is a load, and no single file can cross one.

import { afterAll, beforeAll, expect, test } from 'bun:test';
// why: Bun ships no temp-directory primitive and no recursive delete.
import { mkdtempSync, rmSync } from 'node:fs';
// why: Bun exposes no tmpdir(); only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';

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

/** One worker runs `files` in order, as `x test` does, and every test in them passes. */
async function greenOf(files: Readonly<Record<string, string>>): Promise<void> {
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
}

const VENDOR = `'https://vendor.test/v1'`;

test('a mock ends with its test, and with its file', async () => {
  await greenOf({
    'a.test.ts': `beforeAll(() => { mockJson('https://file.test/*', {}); });
test('a1', async () => { mockJson('GET https://vendor.test/*', { ok: true }); expect(await status(${VENDOR})).toBe(200); });
test('a2', async () => {
  expect(await status(${VENDOR})).toBe('X_TEST_NETWORK_SEALED');
  expect(await status('https://file.test/')).toBe(200);
});`,
    'b.test.ts': `test('b1', async () => {
  expect(await status(${VENDOR})).toBe('X_TEST_NETWORK_SEALED');
  expect(await status('https://file.test/')).toBe('X_TEST_NETWORK_SEALED');
});`,
  });
}, 30_000);

test('an allowed host ends with its test, and the log with its file', async () => {
  await greenOf({
    'a.test.ts': `test('a1', async () => { allowHost('closed.invalid'); expect(await status('https://closed.invalid/')).not.toBe('X_TEST_NETWORK_SEALED'); });
test('a2', async () => { expect(await status('https://closed.invalid/')).toBe('X_TEST_NETWORK_SEALED'); expect(requestLog().length).toBe(2); });`,
    'b.test.ts': `test('b1', () => { expect(requestLog()).toEqual([]); });`,
  });
}, 30_000);

test('what a file, a beforeEach, a preload or the test itself set up is nobody else’s', async () => {
  await greenOf({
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
}, 30_000);

test('tests running at once own their mocks until the last of them ends', async () => {
  await greenOf({
    'a.test.ts': `for (const name of ['x', 'y', 'z']) test.concurrent(name, async () => {
  mockJson(\`https://\${name}.test/*\`, {});
  await Bun.sleep(name === 'x' ? 40 : 5);
  expect(await status(\`https://\${name}.test/\`)).toBe(200);
});`,
  });
}, 30_000);

test('a host the file opened stays the file’s after a test opens it again', async () => {
  await greenOf({
    'a.test.ts': `beforeAll(() => allowHost('file.invalid'));
test('a1', () => allowHost('file.invalid'));
test('a2', async () => { expect(await status('https://file.invalid/')).not.toBe('X_TEST_NETWORK_SEALED'); });`,
  });
}, 30_000);
