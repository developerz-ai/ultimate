// `docs/ops/03-observability.md` says it lists the series the framework emits. It was seven short:
// a list kept by hand beside code that adds a series is one nobody can alert from. Held to
// `declaredSeries`, the same names the chart's alert rules and dashboard are held to.

import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { declaredSeries } from './lib/declared-series';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './lib/run';

setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

const PAGE = 'docs/ops/03-observability.md';
/** Declared in no process: the example metric `fix-command.ts`'s comment reads a citation from. */
const EXAMPLES: ReadonlySet<string> = new Set(['orders_total']);

/**
 * The declared series with no row, each as a whole name: `queue_dead` is not `queue_dead_jobs`. Read
 * off the first column of the series table alone: the prose under it names `queue_demand` too.
 */
const unlisted = (page: string, declared: ReadonlySet<string>): readonly string[] => {
  const table = page.split('\n| Series |')[1]?.split('\n\n')[0] ?? '';
  const names = table.split('\n').map((row) => row.split('|')[1] ?? '');
  const written = new Set(names.join('\n').match(/[a-z][a-z0-9_:]+/g));
  return [...declared].filter((name) => !EXAMPLES.has(name) && !written.has(name)).sort();
};

describe('unit · docs · the observability page lists every series', () => {
  test('every series a package declares is on the page', async () => {
    const declared = await declaredSeries(repoRoot());
    const page = await Bun.file(`${repoRoot()}/${PAGE}`).text();

    expect(declared.size).toBeGreaterThan(30);
    // fix: add a row for each to the series table of docs/ops/03-observability.md
    expect(unlisted(page, declared)).toEqual([]);
  });

  const table = (row: string, after = ''): string =>
    `Text.\n\n| Series | Type |\n|---|---|\n| ${row} |\n\n${after}`;

  test('a series the table only holds the start of is unlisted', () => {
    const declared = new Set(['queue_dead', 'queue_dead_jobs']);
    expect(unlisted(table('`queue_dead_jobs` | gauge'), declared)).toEqual(['queue_dead']);
  });

  test('a series named in the prose, or in another`s row, has no row of its own', () => {
    const page = table('`queue_depth` | gauge, beside `queue_demand`', 'Scale on `queue_demand`.');
    expect(unlisted(page, new Set(['queue_depth', 'queue_demand']))).toEqual(['queue_demand']);
  });
});
