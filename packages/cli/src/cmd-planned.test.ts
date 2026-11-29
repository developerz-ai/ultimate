// The planned tables stay empty and nothing in the registry claims otherwise; no builder of a
// planned refusal is left.

import { describe, expect, test } from 'bun:test';
import { PLANNED_COMMANDS, PLANNED_SUBCOMMANDS } from './cmd-planned';
import { commandFor, SPECS } from './registry';

describe('unit · the planned tables', () => {
  // A row here would reach no parser and no `run`: the registry no longer builds commands from it.
  test('both are empty', () => {
    expect(PLANNED_COMMANDS).toEqual([]);
    expect(PLANNED_SUBCOMMANDS).toEqual([]);
  });

  test('no registered command is labelled planned', () => {
    expect(SPECS.filter((spec) => spec.summary.endsWith('(planned)'))).toEqual([]);
  });

  test('names are unique across the whole registry', () => {
    const names = SPECS.map((spec) => spec.name);
    expect(new Set(names).size).toBe(names.length);
  });

  // Plan 101b slice 13: each left with a decision row in wiki/Known-Gaps.md naming its extension
  // point.
  test('branch, ai and money left the registry, each with its Known-Gaps decision', async () => {
    const gaps = await Bun.file(`${import.meta.dir}/../../../wiki/Known-Gaps.md`).text();
    for (const [name, row] of [
      ['branch', '| `x branch`,'],
      ['ai', '| `x ai`:'],
      ['money', '| `x money add-currency`,'],
    ] as const) {
      expect([name, commandFor(name)]).toEqual([name, undefined]);
      expect([name, gaps.includes(row) && gaps.includes('not planned')]).toEqual([name, true]);
    }
  });
});

// 32.0.0: the last builder of a planned refusal went with the planned commands. A command either
// ships or the parser refuses it as unknown; nothing builds an `X_NOT_IMPLEMENTED` for one.
describe('unit · plannedSubcommand', () => {
  test('is gone from the module', async () => {
    const planned: Record<string, unknown> = await import('./cmd-planned');
    expect(planned['plannedSubcommand']).toBeUndefined();
  });
});
