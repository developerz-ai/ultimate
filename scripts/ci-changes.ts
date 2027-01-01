#!/usr/bin/env bun
// Does this diff reach the heavy CI jobs at all? `heavy: false` only when every changed path is
// prose no such job reads — `wiki/`, `docs/` and root markdown — and true on any doubt: an empty or
// missing list, a quoted path, a path the allowlist does not name. Never red: a doubt is a full run.
// Beside it, the `scaffold-smoke` matrix for this event (`lib/ci/scaffold-matrix.ts`).
//
//   bun run scripts/ci-changes.ts <file-of-paths> [--event <github.event_name>] [--json]

import { flagString, parseScriptArgs } from './lib/args';
import { scaffoldPlan } from './lib/ci/scaffold-matrix';
import { report } from './lib/log';

/**
 * Prose no heavy job reads. `windows`, `macos`, `scaffold-smoke`, `fault-drills`, `container` and
 * `compose-deploy` run code, scaffolds and images; a wiki page or a decision record changes none
 * of them. Markdown under `packages/`, `scripts/`, `docker/`, `examples/` or `dummy/` is NOT here:
 * a package's README ships in its tarball, and an app's docs are its build input. The gate still
 * reads all of it (`errors`, `manifest`, the doc guards) and runs on every diff. `docs/` holds
 * markdown and one `.yml` kind, a plan's `status.yml`, which only the gate's plan guards read.
 */
const PROSE = [
  /^wiki\/(?:[\w.-]+\/)*[\w-][\w.-]*\.md$/,
  /^docs\/(?:[\w.-]+\/)*[\w-][\w.-]*\.(?:md|yml)$/,
  /^[\w-][\w.-]*\.md$/,
];

/**
 * Pages with a block `compose-deploy` runs (`docker/deploy-proof/render.sh`). An edit to one is an
 * edit to that proof: skipped as prose, it would go red on the next push that changed code instead.
 * Prose to every other job, so it starts that one alone (`deploys`).
 */
const EXECUTED_PAGES: readonly string[] = ['wiki/Auth.md', 'wiki/Deploy-To-Render.md'];

export interface ChangeVerdict {
  readonly heavy: boolean;
  /** `heavy`, or a page `compose-deploy` executes changed. */
  readonly deploys: boolean;
  /** The changed paths that are not proven prose: why `heavy` is true. */
  readonly code: readonly string[];
  readonly reason: string;
}

const isProse = (path: string): boolean =>
  !path.split('/').includes('..') && PROSE.some((pattern) => pattern.test(path));

export function classifyChanges(files: readonly string[]): ChangeVerdict {
  if (files.length === 0) {
    const reason = 'no changed paths were read, so nothing is proven';
    return { heavy: true, deploys: true, code: [], reason };
  }
  const code = files.filter((path) => !isProse(path));
  const heavy = code.length > 0;
  return {
    heavy,
    deploys: heavy || files.some((path) => EXECUTED_PAGES.includes(path)),
    code,
    reason: heavy
      ? `${code.length} of ${files.length} changed path(s) not prose`
      : `${files.length} changed path(s), every one prose`,
  };
}

/** `git diff --name-only` output, one path a line; `undefined` (no file) is an empty list. */
export const parseChangedFiles = (text: string | undefined): readonly string[] =>
  (text ?? '')
    .split('\n')
    .map((line) => line.replace(/\r$/, ''))
    .filter((line) => line.trim() !== '');

if (import.meta.main) {
  const args = parseScriptArgs(Bun.argv.slice(2));
  const path = args.positionals[0];
  const file = path === undefined ? undefined : Bun.file(path);
  const text = file !== undefined && (await file.exists()) ? await file.text() : undefined;
  const files = parseChangedFiles(text);
  const verdict = classifyChanges(files);
  const event = flagString(args, 'event');
  const scaffold = scaffoldPlan(files, typeof event === 'string' ? event : '');
  report(
    {
      ok: true,
      script: 'ci-changes',
      summary: `heavy=${String(verdict.heavy)}: ${verdict.reason}; scaffold: ${scaffold.reason}`,
      data: { ...verdict, scaffold },
      lines: verdict.code.slice(0, 20),
    },
    args.json,
  );
}
