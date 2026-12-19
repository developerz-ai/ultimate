// `scope-surfaces.test.ts` after a file that declares a confirmation gate, in ONE process — the
// order CI's `bun test ./packages/mcp` produced (#1785). `mcpConfirmations` registers its gate by
// tool name in `@ultimat3/action`'s process-global table, which only `resetActions` empties, so a
// file declaring one at module scope with no teardown held `refundOrder` for every later file.

import { expect, test } from 'bun:test';

const REPO = Bun.fileURLToPath(new URL('../../../', import.meta.url));

test('a module-scope confirmation gate does not outlive its file', () => {
  const run = Bun.spawnSync(
    [
      process.execPath,
      'test',
      './packages/mcp/src/confirmation-errors.test.ts',
      './packages/mcp/src/scope-surfaces.test.ts',
    ],
    { cwd: REPO, env: Bun.env, stdout: 'pipe', stderr: 'pipe', timeout: 25_000 },
  );
  const output = `${run.stdout.toString()}${run.stderr.toString()}`;
  // The child's whole report rides in the diff: a red names the token and the tool it lost.
  expect({ exitCode: run.exitCode, output }).toEqual({
    exitCode: 0,
    output: expect.stringContaining(' 0 fail'),
  });
}, 30_000);
