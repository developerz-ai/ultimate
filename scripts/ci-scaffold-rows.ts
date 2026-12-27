#!/usr/bin/env bun
// Which scaffolds does a push still owe that reuses the green run of its pull request? That run may
// have been a sample (`lib/ci/scaffold-matrix.ts`), and a green sample proves the rows it ran. Read
// off the names of the jobs that passed there; no list is every row. Never red: a doubt runs all.
//
//   bun run scripts/ci-scaffold-rows.ts <file-of-passed-job-names> [--json]

import { parseScriptArgs } from './lib/args';
import type { ScaffoldRow } from './lib/ci/scaffold-matrix';
import { SCAFFOLD_ROWS } from './lib/ci/scaffold-matrix';
import { report } from './lib/log';

/** The rows of `scaffold-smoke` that no job of `passed` is, by the `name:` ci.yml gives each. */
export const outstandingScaffolds = (passed: readonly string[]): readonly ScaffoldRow[] =>
  SCAFFOLD_ROWS.filter((row) => !passed.includes(`scaffold-smoke (${row.app})`));

/** What `tested` hands on: a matrix as `changes` writes one, or `all`. Said, since silence is a doubt. */
export const scaffoldVerdict = (rows: readonly ScaffoldRow[]): string =>
  rows.length === 0 ? 'all' : JSON.stringify({ include: rows });

if (import.meta.main) {
  const args = parseScriptArgs(Bun.argv.slice(2));
  const file = Bun.file(args.positionals[0] ?? '');
  const names = (await file.exists()) ? (await file.text()).split('\n') : [];
  const rows = outstandingScaffolds(names.map((name) => name.trim()));
  const left = rows.map((row) => row.app).join(', ');
  report(
    {
      ok: true,
      script: 'ci-scaffold-rows',
      summary:
        rows.length === 0
          ? 'the reused run passed every scaffold'
          : `${String(rows.length)} of ${String(SCAFFOLD_ROWS.length)} scaffolds passed in no job of the reused run: ${left}`,
      data: { verdict: scaffoldVerdict(rows) },
    },
    args.json,
  );
}
