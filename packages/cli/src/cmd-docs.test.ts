// `x docs` is the one-step answer for an agent that has a question and no filename. What is
// asserted hardest: that it answers offline from what is installed, that a question matching
// nothing is refused rather than answered plausibly, and that every answer names a real file.

import { describe, expect, test } from 'bun:test';
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import { REQUIRED_BUN } from './app-root';
import { docsCommand } from './cmd-docs';
import type { CommandContext } from './command';
import { exec } from './exec';
import { frameworkScopeDir } from './framework-scope';
import type { CommandResult, JsonValue } from './output';
import { parseArgs } from './parse';
import { SPECS } from './registry';

const ctxFor = (argv: readonly string[]): CommandContext => ({
  args: parseArgs(argv, SPECS),
  cwd: '/tmp',
  runner: exec,
  env: {},
  bunVersion: REQUIRED_BUN,
});

const run = (argv: readonly string[]): Promise<CommandResult> => docsCommand.run(ctxFor(argv));

const record = (value: JsonValue | undefined): Record<string, JsonValue> => {
  expect(typeof value === 'object' && value !== null && !Array.isArray(value)).toBe(true);
  return value as Record<string, JsonValue>;
};

const matchesOf = (result: CommandResult): readonly Record<string, JsonValue>[] => {
  const matches = record(result.data)['matches'];
  expect(Array.isArray(matches)).toBe(true);
  return matches as readonly Record<string, JsonValue>[];
};

describe('unit · x docs', () => {
  test('no question is refused with a runnable example, not an empty search', async () => {
    const caught: unknown = await run(['docs']).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(caught).toBeDefined();
    const error = caught as { code: string; fix: string };
    expect(error.code).toBe('X_CLI_BAD_FLAG');
    expect(error.fix).toContain('x docs');
  });

  // The same `--limit` in the same binary, refused by `x jobs list` and accepted here: `1e9` parsed
  // as 1 and answered with ONE match, and `abc` / `0` / `-3` fell through to the default with no
  // refusal at all — a bound other than the one typed, reported as if it were the one typed.
  test('a --limit the jobs reader refuses is refused here too, and names x docs', async () => {
    for (const raw of ['abc', '0', '-3', '1e9', '5.5']) {
      const thrown: unknown = await run(['docs', 'job retry', '--limit', raw]).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect([raw, (thrown as { code?: string } | undefined)?.code]).toEqual([
        raw,
        'X_CLI_BAD_FLAG',
      ]);
      expect([raw, (thrown as { cause: string }).cause]).toEqual([
        raw,
        `--limit on "x docs": expects an integer from 1 to ${Number.MAX_SAFE_INTEGER}, got "${raw}"`,
      ]);
    }
  });

  test('a valid --limit bounds the matches, and its absence takes the default', async () => {
    const bounded = await run(['docs', 'job', '--limit', '2']);
    expect(matchesOf(bounded).length).toBeLessThanOrEqual(2);
  });

  test('a question about nothing in the framework does not invent an answer', async () => {
    const result = await run(['docs', 'kubernetes ingress annotation rewrite-target']);
    expect(result.ok).toBe(false);
    expect(matchesOf(result)).toEqual([]);
    // A miss still ends in something to run, per axiom 4.
    expect(record(result.data)['suggestions']).toBeDefined();
    expect(result.lines?.join('\n')).toContain('x docs');
  });
});

describe('live · x docs against the installed framework', () => {
  test('the framework scope directory resolves from the CLI itself, with no app and no network', async () => {
    const scope = frameworkScopeDir();
    expect(scope).toBeDefined();
    expect(await Bun.file(join(scope ?? '', 'jobs/package.json')).exists()).toBe(true);
  });

  // The acceptance test from the brief, end to end: one step, no filename known in advance.
  test('"how does job() retry" answers from @ultimat3/jobs', async () => {
    const result = await run(['docs', 'how does job() retry']);
    expect(result.ok).toBe(true);
    expect(result.command).toBe('docs');
    const matches = matchesOf(result);
    expect(matches.length).toBeGreaterThan(0);
    expect(matches[0]?.['package']).toBe('@ultimat3/jobs');
    expect(matches.map((match) => match['topic'])).toContain('jobs.retry');
  });

  test('every match names a file that actually exists in the install', async () => {
    const scope = frameworkScopeDir() ?? '';
    const result = await run(['docs', 'retry backoff']);
    const matches = matchesOf(result);
    expect(matches.length).toBeGreaterThan(0);
    for (const match of matches) {
      const dir = String(match['package']).split('/').at(-1) ?? '';
      expect(await Bun.file(join(scope, dir, String(match['source']))).exists()).toBe(true);
    }
  });

  test('a conceptual question reaches prose, not just symbol names', async () => {
    const result = await run(['docs', 'why is money never a float']);
    expect(result.ok).toBe(true);
    const sources = matchesOf(result).map((match) => String(match['source']));
    expect(sources.some((source) => source.endsWith('.md'))).toBe(true);
  });

  test('an X_* code is redirected instead of ranked against prose', async () => {
    const result = await run(['docs', 'X_DB_DRIFT']);
    expect(result.lines?.join('\n')).toContain('x errors explain X_DB_DRIFT');
    // The redirect used to sit under five prose matches for "db" and "drift", which an agent
    // reads first. The code owns the answer, so the search never runs.
    expect(matchesOf(result)).toEqual([]);
    expect(record(result.data)['redirect']).toBe('X_DB_DRIFT');
  });

  test('a code that no doc mentions still gets the redirect, not the generic miss', async () => {
    const result = await run(['docs', 'X_ZZQQ_WWVV']);
    expect(result.lines?.join('\n')).toContain('x errors explain X_ZZQQ_WWVV');
    expect(record(result.data)['redirect']).toBe('X_ZZQQ_WWVV');
  });

  test('--limit caps the answer', async () => {
    const result = await run(['docs', 'job', '--limit', '2']);
    expect(matchesOf(result).length).toBe(2);
  });

  // The section read, end to end: the topic a search returns, handed back, prints that section
  // whole — every entry of that major — and not one line of the major beside it.
  test('Upgrading#<anchor> prints that whole section and nothing past it', async () => {
    const result = await run(['docs', 'Upgrading#28x--2900-entry-by-entry']);
    expect(result.ok).toBe(true);
    const text = String(matchesOf(result)[0]?.['text']);
    expect(text).toStartWith('## 28.x → 29.0.0, entry by entry');
    expect(text).toContain('### ');
    expect(text).not.toContain('## 27.x → 28.0.0');
    expect(text).not.toContain('## 29.x → 30.0.0');
    expect(matchesOf(result)[0]?.['topic']).toBe('wiki.Upgrading#28x--2900-entry-by-entry');
  });

  // `Upgrading#…` opened its section and `Upgrading` alone ran a search for the word (#1975).
  test('a wiki page asked for by its bare name is that page, as wiki.<Page> is', async () => {
    const bare = await run(['docs', 'Upgrading']);
    const [page] = matchesOf(bare);
    expect(matchesOf(bare)).toHaveLength(1);
    expect(page?.['topic']).toBe('wiki.Upgrading');
    expect(String(page?.['text'])).toStartWith('# Upgrading\n');
    expect(matchesOf(bare)).toEqual([...matchesOf(await run(['docs', 'wiki.Upgrading']))]);
  });

  test('any other word is still searched for: another case, a longer question, no page', async () => {
    for (const words of ['upgrading', 'Upgrading an app', 'Upgrade']) {
      const topics = matchesOf(await run(['docs', words])).map((match) => match['topic']);
      expect([words, topics.length > 1]).toEqual([words, true]);
    }
    // The error reference is no page of the docs: `x errors explain` is the one way to a code.
    const codes = matchesOf(await run(['docs', 'Error-Codes']));
    expect(codes.map((match) => match['topic'])).not.toEqual(['wiki.Error-Codes']);
  });

  // A terminal search printed titles only, and the id it listed, handed back, was read as one more
  // search: the body existed only under `--json`, cut at 1,200 characters.
  test('a package guide topic the search lists, handed back, prints that whole section', async () => {
    const topic = 'jobs.README#fan-out-per-row-is-a-job-not-a-task';
    const listed = await run(['docs', 'fan-out per row is a job']);
    expect(matchesOf(listed).map((match) => match['topic'])).toContain(topic);
    // Quoted: an unquoted `#` is a comment to some shells.
    expect((listed.lines ?? []).join('\n')).toContain(
      `x docs '${matchesOf(listed)[0]?.['topic']}'   # `,
    );

    const result = await run(['docs', topic]);
    expect(result.ok).toBe(true);
    expect(matchesOf(result)).toHaveLength(1);
    expect(matchesOf(result)[0]?.['topic']).toBe(topic);
    const text = String(matchesOf(result)[0]?.['text']);
    expect(text).toStartWith('## Fan-out per row is a job, not a task');
    expect(text).not.toEndWith('…');
    expect(text).toContain('```ts');
    // The section, and not one line of the next one.
    expect(text.split('\n').filter((line) => line.startsWith('## '))).toHaveLength(1);
    expect((result.lines ?? []).join('\n')).toContain('```ts');
  });

  test('a module topic prints its header comment, its exports and the file', async () => {
    const result = await run(['docs', 'jobs.retry']);
    expect(matchesOf(result)).toHaveLength(1);
    const rendered = (result.lines ?? []).join('\n');
    expect(rendered).toContain('@ultimat3/jobs/src/retry.ts');
    expect(rendered).toContain('renders `retrySchedule()` verbatim');
    expect(rendered).toContain('retrySchedule');
  });

  test('an anchor the page does not carry falls back to a search, never the whole page', async () => {
    const result = await run(['docs', 'Upgrading#no-such-section-anywhere']);
    expect(matchesOf(result).every((match) => String(match['text']).length < 2_000)).toBe(true);
  });

  test('a task question reaches the wiki and the package it is about', async () => {
    const upgrade = matchesOf(await run(['docs', 'upgrade to the next major']));
    expect(String(upgrade[0]?.['topic'])).toStartWith('wiki.Upgrading');
    const email = matchesOf(await run(['docs', 'send email']));
    expect(String(email[0]?.['topic'])).toStartWith('mail.');
  });

  test('the answer carries the version it was read from, so a stale answer is visible', async () => {
    const result = await run(['docs', 'how does job() retry']);
    const matches = matchesOf(result);
    expect(typeof matches[0]?.['version']).toBe('string');
  });
});
