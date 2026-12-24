// A name resolved only because an earlier test mocked its host. Witnessed from a child `bun test`,
// as `network-owner.test.ts` is: what a test leaves behind is seen from the next one, on stderr.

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
  dir = mkdtempSync(join(tmpdir(), 'x-network-lookup-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const at = (file: string): string => JSON.stringify(join(import.meta.dir, file));
const HEAD = `import { beforeAll, expect, test } from 'bun:test';
import { mockJson } from ${at('index.ts')};
const resolved = async () => (await Bun.dns.lookup('vendor.test')).map((one) => one.address);
const MOCKED = ['11.11.11.11'];
`;

/** What a green run of `body` warned of; a red one is no witness. */
async function warningsOf(body: string): Promise<readonly string[]> {
  const run = join(dir, crypto.randomUUID());
  await Bun.write(join(run, 'bunfig.toml'), `[test]\npreload = [${at('preload.ts')}]\n`);
  await Bun.write(join(run, 'a.test.ts'), HEAD + body);
  const child = Bun.spawn(['bun', 'test', './a.test.ts'], {
    cwd: run,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const output = `${await new Response(child.stdout).text()}${await new Response(child.stderr).text()}`;
  if ((await child.exited) !== 0) expect.unreachable(output);
  return testWarningsIn(output);
}

test('a lookup answered by an earlier test’s mock names the mock', async () => {
  const warnings =
    await warningsOf(`test('a1', async () => { mockJson('https://vendor.test/*', {}); expect(await resolved()).toEqual(MOCKED); });
test('a2', async () => { expect(await resolved()).toEqual(MOCKED); });`);
  expect(warnings).toEqual([
    `LOOKUP dns://vendor.test was answered by a mock an earlier test left, made at a.test.ts:5; run alone, this call is X_TEST_NETWORK_SEALED — fix: mockFetch('https://vendor.test/*', …) in the test that makes the call, or in its file's beforeEach; from the next major a mock ends with its test`,
  ]);
}, 30_000);

test('a host the file or the test itself mocks is nobody else’s, whoever mocked it last', async () => {
  const warnings = await warningsOf(`beforeAll(() => mockJson('https://vendor.test/v1', {}));
test('a1', async () => { mockJson('https://vendor.test/*', {}); expect(await resolved()).toEqual(MOCKED); });
test('a2', async () => { expect(await resolved()).toEqual(MOCKED); });
test('a3', async () => { mockJson('https://vendor.test/v2', {}); expect(await resolved()).toEqual(MOCKED); });`);
  expect(warnings).toEqual([]);
}, 30_000);
