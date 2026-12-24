// An agent runs the fix it is answered. Under an app's `x mcp serve` that is `bunx x …`; an answer
// said `x …`, which no app has, and the call failed as a missing command.

import { expect, test } from 'bun:test';
import { installFixSpelling, UltimateError } from '@ultimat3/core';
import { asFrameworkError, renderFrameworkError } from './framework-error';

test('an MCP answer spells its fix as this process’s reader runs it', () => {
  const error = asFrameworkError(
    new UltimateError({ code: 'X_INPUT_INVALID', cause: 'c', fix: 'x actions show createPost' }),
  );
  if (error === undefined) return expect.unreachable('a coded error was not read as one');
  const undo = installFixSpelling((fix) => fix.replace(/^x /, 'bunx x '));
  try {
    expect(renderFrameworkError(error)).toContain('  fix:   bunx x actions show createPost');
  } finally {
    undo();
  }
  expect(renderFrameworkError(error)).toContain('  fix:   x actions show createPost');
});
