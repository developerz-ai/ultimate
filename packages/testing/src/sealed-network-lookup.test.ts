// A name resolves while a mock of its host is somebody's in this test, and no longer. Witnessed from a
// child `bun test`, as `network-owner.test.ts` is: what a test leaves behind is seen from the next one.

import { afterAll, beforeAll, expect, test } from 'bun:test';
// why: Bun ships no temp-directory primitive and no recursive delete.
import { mkdtempSync, rmSync } from 'node:fs';
// why: Bun exposes no tmpdir(); only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';

let dir = '';
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'x-network-lookup-'));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const at = (file: string): string => JSON.stringify(join(import.meta.dir, file));
const HEAD = `import { beforeAll, expect, test } from 'bun:test';
import { mockJson } from ${at('index.ts')};
const resolved = () => Bun.dns.lookup('vendor.test').then((all) => all.map((one) => one.address), (e) => e.code);
const MOCKED = ['11.11.11.11'];
`;

/** Every test in `body` passes, run in order in a process of its own. */
async function greenOf(body: string): Promise<void> {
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
}

test('a lookup an earlier test’s mock would have answered is sealed', async () => {
  await greenOf(`test('a1', async () => { mockJson('https://vendor.test/*', {}); expect(await resolved()).toEqual(MOCKED); });
test('a2', async () => { expect(await resolved()).toBe('X_TEST_NETWORK_SEALED'); });`);
}, 30_000);

test('a host the file mocks resolves in every test of it, whoever mocked it last', async () => {
  await greenOf(`beforeAll(() => mockJson('https://vendor.test/v1', {}));
test('a1', async () => { mockJson('https://vendor.test/*', {}); expect(await resolved()).toEqual(MOCKED); });
test('a2', async () => { expect(await resolved()).toEqual(MOCKED); });
test('a3', async () => { mockJson('https://vendor.test/v2', {}); expect(await resolved()).toEqual(MOCKED); });`);
}, 30_000);
