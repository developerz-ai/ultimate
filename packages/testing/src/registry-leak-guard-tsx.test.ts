// A `.test.tsx` is a test file to the guard as a `.test.ts` is (#1786): its load is a file boundary,
// so it gets its per-file database deadline and starts from the registries the file before it was
// handed — and its JSX still compiles with render's factory, never Bun's own.

import { describe, expect, test } from 'bun:test';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { runFixtures } from './registry-guard-run-fixture';

const ACTION = join(import.meta.dir, '..', '..', 'action', 'src', 'index.ts');
const JSX = join(import.meta.dir, '..', '..', 'render', 'src', 'jsx.ts');

const gater = (name: string, jsx: boolean): string => `import { expect, test } from 'bun:test';
import { gatedToolNames, registerToolGate } from ${JSON.stringify(ACTION)};
${jsx ? `import { isJsxNode } from ${JSON.stringify(JSX)};` : ''}

test('${name} starts with no tool gated, and leaves one gate behind', () => {
  ${jsx ? "expect(isJsxNode(<p class='x'>hi</p>)).toBe(true);" : ''}
  expect(gatedToolNames()).toEqual([]);
  registerToolGate(['refund-${name}'], async (_call, run) => run());
});
`;

/** Names `liveTest`, a database signal, and outlasts Bun's 5 s default but not the 20 s one. */
const SLOW_DB_TSX = `import { expect, test } from 'bun:test';
import { isJsxNode } from ${JSON.stringify(JSX)};
// reaches the database the way a liveTest file does

test('a database file outlasting the unit deadline', async () => {
  await Bun.sleep(5_300);
  expect(isJsxNode(<b>done</b>)).toBe(true);
});
`;

describe('a .test.tsx file, under the registry guard', () => {
  test('its load is a file boundary: the previous file’s body is undone first', async () => {
    const { output, exitCode } = await runFixtures({
      'one.test.ts': gater('one', false),
      'two.test.tsx': gater('two', true),
    });
    expect(output).toContain('2 pass');
    expect(exitCode).toBe(0);
  }, 30_000);

  test('a database .test.tsx gets the per-file 20 s deadline, not Bun’s 5 s', async () => {
    const { output, exitCode } = await runFixtures({
      'a.test.ts': "import { test } from 'bun:test';\ntest('unit', () => {});\n",
      'b.test.tsx': SLOW_DB_TSX,
    });
    expect(output).not.toContain('timed out');
    expect(output).toContain('2 pass');
    expect(exitCode).toBe(0);
  }, 30_000);
});
