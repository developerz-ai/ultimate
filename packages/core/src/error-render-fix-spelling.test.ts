// A fix is copied from wherever it is read, so what a server prints names the command this process's
// reader can run. The error keeps what its author wrote, and so does all of `errors.ts`: it is in
// every island, and a browser prints no command.

import { afterEach, describe, expect, test } from 'bun:test';
import { installFixSpelling, spellFix } from './error-render';
import { UltimateError } from './errors';
import { structuredLogger } from './logger';

const bunx = (fix: string): string => fix.replace(/^x /, 'bunx x ');
const undone: (() => void)[] = [];
const install = (spell: (fix: string) => string): (() => void) => {
  const undo = installFixSpelling(spell);
  undone.push(undo);
  return undo;
};
afterEach(() => {
  for (const undo of undone.splice(0)) undo();
});

const logged = (fields: Record<string, unknown>): unknown => {
  const lines: string[] = [];
  structuredLogger({ level: 'info', writer: (line) => lines.push(line) }).warn('m', fields);
  return JSON.parse(lines[0] ?? '{}').fix;
};

describe('installFixSpelling', () => {
  test('nothing installed, a fix reads as it was written', () => {
    expect(spellFix('x routes --json')).toBe('x routes --json');
    expect(logged({ fix: 'x db gen "add note"' })).toBe('x db gen "add note"');
  });

  test('a printed fix and a log line are spelt; the error is what its author wrote', () => {
    install(bunx);
    expect(spellFix('x routes --json')).toBe('bunx x routes --json');
    expect(logged({ fix: 'x db gen "add note"' })).toBe('bunx x db gen "add note"');
    expect(logged({ fix: 7 })).toBe(7);
    const error = new UltimateError({ code: 'X_INTERNAL', cause: 'c', fix: 'x routes --json' });
    expect([error.fix, error.toJSON().fix]).toEqual(['x routes --json', 'x routes --json']);
    expect(error.format()).toEndWith('  fix:   x routes --json');
  });

  test('an undo removes its own install, whichever order they end in', () => {
    const outer = install(bunx);
    const inner = install((fix) => `npx ${fix}`);
    outer();
    expect(spellFix('x dev')).toBe('npx x dev');
    inner();
    inner();
    expect(spellFix('x dev')).toBe('x dev');
  });
});
