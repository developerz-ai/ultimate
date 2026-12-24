// The README's command table against the registry the parser reads: thirteen registered commands
// had no row, and nothing said so. Both ways, because a row for a command that is gone is a
// command an agent types.

import { describe, expect, test } from 'bun:test';
import { SPECS } from './registry';

const README = `${import.meta.dir}/../README.md`;

/** The code spans of the first cell of every row of the table headed `Command`, `x ` and after. */
async function documented(): Promise<readonly string[]> {
  const lines = (await Bun.file(README).text()).split('\n');
  const head = lines.findIndex((line) => /^\| Command \|/.test(line));
  expect(head).toBeGreaterThan(-1);
  const end = lines.findIndex((line, at) => at > head && !line.startsWith('|'));
  const calls: string[] = [];
  for (const row of lines.slice(head + 2, end < 0 ? undefined : end)) {
    // A `\|` is text inside the cell; a bare one ends it.
    const cell = /^\|((?:\\\||[^|])*)\|/.exec(row)?.[1] ?? '';
    for (const [, call] of cell.matchAll(/`x ([^`]+)`/g)) {
      calls.push((call ?? '').replaceAll('\\|', '|'));
    }
  }
  return calls;
}

const specOf = (call: string) => SPECS.find((spec) => spec.name === call.split(' ')[0]);

describe('unit · the README command table is the registry', () => {
  test('every registered command has a row', async () => {
    const calls = await documented();
    const named = new Set(calls.map((call) => call.split(' ')[0]));
    expect(SPECS.map((spec) => spec.name).filter((name) => !named.has(name))).toEqual([]);
  });

  test('every row is a registered command, and every subcommand it lists is one of its', async () => {
    const calls = await documented();
    expect(calls.length).toBeGreaterThanOrEqual(SPECS.length);
    expect(calls.filter((call) => specOf(call) === undefined)).toEqual([]);
    const unknown = calls.flatMap((call) => {
      const subcommands = specOf(call)?.subcommands;
      const listed = /^\S+ ([a-z][a-z-]*(?:\|[a-z][a-z-]*)*)/.exec(call)?.[1]?.split('|') ?? [];
      if (subcommands === undefined) return [];
      return listed
        .filter((name) => !subcommands.includes(name))
        .map((name) => `x ${call.split(' ')[0]} ${name}`);
    });
    expect(unknown).toEqual([]);
  });
});
