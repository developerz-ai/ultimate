#!/usr/bin/env bun
// Writes `scripts/lib/ci/test-weights.json` — the per-file wall ms ci.yml's gate shards are dealt
// on — from CI runs' artifacts, each file's median over them, and prints the shard loads the new
// weights predict against round-robin. Refresh from the last ten or so green runs, one directory
// each (artifacts are kept 7 days), never from one: a runner is up to a third off the mean.
//
//   gh run download <run-id> -p 'verify-part-unit-*' -p 'test-timings-*' -D .x/ci-run/<run-id>
//   bun run scripts/test-weights.ts .x/ci-run/* [--out <file>] [--json]
//
// `--out` writes elsewhere (a preview, a test); the default is the committed `WEIGHTS_FILE`.

// why: Bun ships no path-basename or path-join primitive.
import { basename, join } from 'node:path';
import { flagString, parseScriptArgs } from './lib/args';
import {
  corpusOf,
  freshWeights,
  medianWeights,
  predictedLoads,
  readMeasuredParts,
  renderWeights,
  WEIGHTS_FILE,
} from './lib/ci/test-weights';
import { report } from './lib/log';
import { repoRoot } from './lib/run';
import { ScriptError } from './lib/script-error';

const SCRIPT = 'test-weights';
const FIX = `gh run download <run-id> -p 'verify-part-unit-*' -p 'test-timings-*' -D .x/ci-run/<run-id> && bun run scripts/${SCRIPT}.ts .x/ci-run/<run-id>`;

/** Seconds at four workers — what a gate part's step wall reads, to compare with a run's log. */
const wall = (loads: readonly number[]): number[] => loads.map((ms) => Math.round(ms / 4000));

if (import.meta.main) {
  const args = parseScriptArgs(Bun.argv.slice(2), {
    names: ['out'],
    values: ['out'],
    refuse: (unknown) =>
      new ScriptError({
        code: 'X_CLI_BAD_FLAG',
        cause: `${SCRIPT} reads artifact directories, one per CI run, --out and --json only, and was given --${unknown.join(', --')}`,
        fix: FIX,
      }),
  });
  const root = repoRoot();
  const dirs = args.positionals;
  const runs = await Promise.all(dirs.map(readMeasuredParts));
  const unpaired = runs.flatMap((run) => run.unpaired);
  const files = medianWeights(runs.map((run) => freshWeights(run.parts)));
  const measured = Object.keys(files).length;
  // An older run timed files the tree has since dropped or renamed; no deal can hand one out.
  for (const file of Object.keys(files)) {
    if (!(await Bun.file(join(root, file)).exists())) delete files[file];
  }
  if (Object.keys(files).length === 0) {
    report(
      {
        ok: false,
        script: SCRIPT,
        summary: 'no weights written',
        findings: [
          {
            code: 'X_CORPUS_UNSCANNED',
            cause:
              measured > 0
                ? `${dirs.join(', ')}: ${String(measured)} file(s) measured, and this tree holds none of them: renamed or deleted since, so a newer run has to be read`
                : `${dirs.join(', ') || 'no directory given'}: no test-timings-<part>-attempt-<n> artifact paired with its verify-part document, so no file was measured${unpaired.length === 0 ? '' : ` (unpaired: ${unpaired.join(', ')})`}`,
            fix: FIX,
          },
        ],
      },
      args.json,
    );
  }
  const ids = dirs.map((dir) => basename(dir)).join(', ');
  const source = dirs.length === 1 ? `ci run ${ids}` : `the median of ci runs ${ids}`;
  const out = flagString(args, 'out') ?? join(root, WEIGHTS_FILE);
  await Bun.write(out, renderWeights({ measuredAt: new Date().toISOString(), source, files }));
  // Each step's corpus, from the last run's parts, dealt as the next run will deal it.
  const parts = runs.at(-1)?.parts ?? [];
  const corpus = corpusOf(parts);
  const shards = new Set(parts.map((p) => p.part)).size;
  const predicted = [shards, shards + 1].map((total) => ({
    shards: total,
    roundRobinSeconds: wall(predictedLoads(corpus, files, total, false)),
    weightedSeconds: wall(predictedLoads(corpus, files, total, true)),
  }));
  report(
    {
      ok: true,
      script: SCRIPT,
      summary: `${out}: ${String(Object.keys(files).length)} file(s), ${source}`,
      data: { file: out, source, files: Object.keys(files).length, predicted },
      lines: [
        ...unpaired.map((name) => `skipped ${name}: no verify-part document beside it`),
        ...predicted.map(
          (row) =>
            `${String(row.shards)} shards, s at 4 workers: round-robin ${row.roundRobinSeconds.join(' ')} · weighted ${row.weightedSeconds.join(' ')}`,
        ),
      ],
    },
    args.json,
  );
}
