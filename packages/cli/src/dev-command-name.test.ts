// The name a lock carries: the command's own words, never an argument somebody typed after them.

import { expect, test } from 'bun:test';
import { commandName, readCommandName } from './dev-command-name';

test.each([
  [['mcp', 'serve', '--transport', 'stdio'], 'x mcp serve'],
  [['dev', '--port', '3000'], 'x dev'],
  [['shot', '/posts'], 'x shot'],
  [['--json'], undefined],
  [[], undefined],
])('%p is %p', (words, name) => {
  expect(commandName(['bun', 'bin.ts', ...words])).toBe(name);
  expect(readCommandName(name)).toBe(name);
});
