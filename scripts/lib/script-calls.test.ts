// The other half of refusing an unread flag: no page, workflow or `fix:` line may tell somebody to
// type one. Five generators documented a `--check` nothing read when this was written.

import { describe, expect, setDefaultTimeout, test } from 'bun:test';
import { COVERAGE_GATE_FLAGS } from './coverage-units';
import { PIN_EDIT_FLAGS } from './pin-edit-main';
import { RATCHET_FLAGS } from './ratchet';
import { REPO_SCAN_TIMEOUT_MS, repoRoot, run } from './run';
import { namedScripts, scriptCalls, takenFlags } from './script-calls';
import { VERIFY_FLAGS } from './verify-args';

// The last case reads every page and script, so the file runs on the repo-scan backstop.
setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

describe('unit · scriptCalls reads a call and the flags it hands over', () => {
  test('by path, with bun flags in front and a quoted value between', () => {
    const line = 'run: bun --no-install run scripts/a.ts "$DIR/x" --event "$E" --json > out.json';
    expect(scriptCalls(line)).toEqual([{ script: 'scripts/a.ts', flags: ['event', 'json'] }]);
  });

  test('a flag inside a quoted substitution belongs to the command inside it', () => {
    const line = 'bun run scripts/a.ts "$(gh pr view --jq .number)" --json';
    expect(scriptCalls(line)).toEqual([{ script: 'scripts/a.ts', flags: ['json'] }]);
  });

  test('a single-quoted argument is passed over, and nothing in it is a flag of the call', () => {
    const line = "bun run scripts/a.ts 'some --value' --chekc";
    expect(scriptCalls(line)).toEqual([{ script: 'scripts/a.ts', flags: ['chekc'] }]);
  });

  test('a value with commas in it is one word, and a word a comma closes ends the command', () => {
    expect(scriptCalls('bun run scripts/a.ts --only lint,unit --chekc')).toEqual([
      { script: 'scripts/a.ts', flags: ['only', 'chekc'] },
    ]);
    const prose = 'bun run scripts/a.ts --only lint, and `--write` when it is right';
    expect(scriptCalls(prose)).toEqual([{ script: 'scripts/a.ts', flags: ['only'] }]);
  });

  test('by package.json name, with the flags that line already passes', () => {
    const named = namedScripts({
      'a:fix': 'bun --preload ./scripts/lib/guard-preload.ts scripts/a.ts --write',
      lint: 'biome check .',
    });
    expect(scriptCalls('`bun run a:fix --json` and `bun run lint --x`', named)).toEqual([
      { script: 'scripts/a.ts', flags: ['write', 'json'] },
    ]);
  });

  test('a usage line in brackets counts, prose after the command does not', () => {
    expect(scriptCalls('bun run scripts/a.ts [--check | --write] [--json]')[0]?.flags).toEqual([
      'check',
      'write',
      'json',
    ]);
    expect(scriptCalls('`bun run scripts/a.ts`; `--check` refuses drift')).toEqual([]);
  });

  test('takenFlags is what is read, what is declared, and what a ratchet shares', () => {
    const source = "flagBool(args, 'write'); parse(argv, { names: ['app', 'keep'] })";
    expect([...takenFlags(source)]).toEqual(['json', 'help', 'write', 'app', 'keep']);
    expect(takenFlags('await ratchetPinMain({})').has('write-pin')).toBe(true);
    expect(takenFlags('await ratchetMain({})').has('write-pin')).toBe(false);
    // What the two mains declare is what a page may name: one list, read by both.
    const shared = (call: string) => [...takenFlags(call)].filter((flag) => flag !== 'help');
    expect(shared('await ratchetMain({})')).toEqual(['json', ...RATCHET_FLAGS.names]);
    expect(shared('await ratchetPinMain({})')).toEqual(['json', ...PIN_EDIT_FLAGS.names]);
  });
});

/** Read by a module of their own, which exports the list. */
const DELEGATED: Readonly<Record<string, readonly string[]>> = {
  'scripts/verify.ts': VERIFY_FLAGS,
  'scripts/coverage-gate.ts': COVERAGE_GATE_FLAGS,
};

/** Dated text keeps the command of its day; a test's own strings are its input. */
const FROZEN = /^docs\/(?:plans|changelog|history)\/|\.test\.tsx?$|\.lock\.json$/;
/** An app has scripts of the same names: there, only a path under `scripts/` is ours. */
const ABOUT_APPS = /^(?:wiki|packages)\//;

test('repo · every documented call of a script uses flags the script takes', async () => {
  const root = repoRoot();
  const manifest: unknown = await Bun.file(`${root}/package.json`).json();
  const named = namedScripts((manifest as { scripts: Record<string, string> }).scripts);
  const pages = ['.github', 'docs', 'wiki', 'scripts', '.dz', '.claude', '*.md', 'packages/*.md'];
  const listed = await run(['git', 'ls-files', '-co', '--exclude-standard', '--', ...pages], {
    cwd: root,
  });
  const taken = new Map<string, ReadonlySet<string>>();
  const wrong: string[] = [];
  let calls = 0;
  for (const path of listed.output.split('\n').filter((line) => !FROZEN.test(line))) {
    const file = Bun.file(`${root}/${path}`);
    if (!/\.(?:md|ya?ml|ts|sh)$/.test(path) || !(await file.exists())) continue;
    for (const call of scriptCalls(await file.text(), ABOUT_APPS.test(path) ? undefined : named)) {
      const script = Bun.file(`${root}/${call.script}`);
      if (!taken.has(call.script)) {
        const source = (await script.exists()) ? await script.text() : '';
        // A script that parses for itself, or hands its words on, is not judged by this rule.
        const judged = /\bparseScriptArgs\(|\bratchet(?:Pin)?Main\(/.test(source);
        taken.set(call.script, judged ? takenFlags(source) : new Set());
      }
      const takes = taken.get(call.script) ?? new Set();
      if (takes.size === 0) continue;
      calls += 1;
      for (const flag of call.flags)
        if (!takes.has(flag) && !DELEGATED[call.script]?.includes(flag))
          wrong.push(`${path}: bun run ${call.script} --${flag}`);
    }
  }
  expect(wrong).toEqual([]);
  // A pattern that stopped matching reads as a clean tree: 1,000 calls were seen on 2026-12-25.
  expect(calls).toBeGreaterThan(300);
});
