#!/usr/bin/env bun
// The cheap ratchets `bun run preflight` runs, in ONE process: each answers the document its own
// command answers under `--json`, one line each, as it settles. `data.ms`, how long it took, is all
// that is added. Twelve processes each read and masked the whole tree for themselves, 33 CPU-seconds
// a preflight; the corpus and its masks are kept per process, so here they are read once.
//
//   bun run scripts/preflight-ratchets.ts [<name>…]   # default: all of them
//
// A ratchet that throws, or whose module does not load, answers no line: `preflight` then runs that
// one alone, where a crash and a half-written import each have a finding of their own. The batch
// exits 1 for either, and for a check that is red, once every verdict it has is out.

import { parseScriptArgs } from './lib/args';
import type { ScriptResult } from './lib/log';
import { render, report, writeOut } from './lib/log';
import { repoRoot } from './lib/run';
import { ScriptError } from './lib/script-error';
import type { CheapRatchet } from './preflight-plan';

type Check = (root: string) => Promise<ScriptResult>;

/** Each loaded only when it is run, so one module mid-edit costs its own answer and no other. */
export const RATCHET_CHECKS: Readonly<Record<CheapRatchet, () => Promise<{ check: Check }>>> = {
  'fix-prose': () => import('./fix-prose'),
  'fix-shell-arg': () => import('./fix-shell-arg'),
  'node-imports': () => import('./node-imports'),
  'secret-compare': () => import('./secret-compare'),
  'proto-index': () => import('./proto-index'),
  'spawn-timeout': () => import('./spawn-timeout'),
  'url-pathname': () => import('./url-pathname'),
  'test-bare-error': () => import('./test-bare-error'),
  'test-real-sleep': () => import('./test-real-sleep'),
  'test-slow': () => import('./test-slow'),
  'factory-names': () => import('./factory-names'),
  'vanished-tests': () => import('./vanished-tests'),
};

/** Each check's document, as it settles; `false` when one was red or gave none. */
export async function answerRatchets(
  root: string,
  checks: Readonly<Record<string, () => Promise<{ check: Check }>>>,
  write: (text: string) => void = writeOut,
): Promise<boolean> {
  let green = true;
  for (const [name, load] of Object.entries(checks)) {
    const started = performance.now();
    try {
      const { check } = await load();
      const result = await check(root);
      const ms = Math.round(performance.now() - started);
      const data = typeof result.data === 'object' ? { ...result.data, ms } : { ms };
      write(`${render({ ...result, script: name, data }, true)}\n`);
      if (!result.ok) green = false;
    } catch (error) {
      // No line for this one: its own process says what is wrong, with the finding a person reads.
      console.error(`${name}:`, error);
      green = false;
    }
  }
  return green;
}

if (import.meta.main) {
  const args = parseScriptArgs(Bun.argv.slice(2));
  const all = Object.keys(RATCHET_CHECKS);
  const unknown = args.positionals.filter((name) => !all.includes(name));
  if (unknown.length > 0) {
    const refused = new ScriptError({
      code: 'X_CLI_BAD_FLAG',
      cause: `${String(unknown.length)} of the names given is no cheap ratchet: they are ${all.join(', ')}`,
      fix: 'bun run scripts/preflight-ratchets.ts --help',
    });
    const findings = [refused.toFinding()];
    report({ ok: false, script: 'preflight-ratchets', summary: 'refused', findings }, args.json);
  }
  const wanted = args.positionals.length > 0 ? args.positionals : all;
  const checks = Object.entries(RATCHET_CHECKS).filter(([name]) => wanted.includes(name));
  if (!(await answerRatchets(repoRoot(), Object.fromEntries(checks)))) process.exitCode = 1;
}
