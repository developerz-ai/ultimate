// What `scripts/pr-threads.ts` decides without the network: the area a review thread belongs to,
// one markdown file per area for a worker to read, and the verdict TSVs a worker writes back —
// parsed whole and refused whole before a single reply is posted.

import { quoteArg } from '../packages/cli/src/shell-quote';
import type { Finding } from './lib/log';

export interface ReviewThread {
  readonly id: string;
  readonly path: string;
  readonly line: number | undefined;
  /** The thread's first comment: the finding itself. */
  readonly body: string;
  readonly author: string;
  /** The thread's LAST comment: a rerun reads its own reply here and never posts it twice. */
  readonly lastReply: string;
}

/**
 * The areas a sweep splits into, first match wins: a review sweep of PR #1782 (156 threads), one
 * worker per area. A worker's file set is its area, so the order puts the narrow areas before the
 * package that holds them (a guard template is `guards`, not `cli`).
 */
export const AREA_RULES: readonly (readonly [area: string, rule: RegExp])[] = [
  ['guards', /^packages\/cli\/src\/(?:.*\/)?[^/]*guard/],
  ['realtime', /^packages\/realtime\/|^wiki\/Realtime\.md$|^packages\/cli\/src\/runtime-cache-bus/],
  [
    'data',
    /^packages\/(?:jobs|entity|db)\/|^wiki\/Jobs-And-Workflows\.md$|^examples\/dummy\/apps\/web\/app\/webhooks\//,
  ],
  ['cli', /^packages\/(?:cli|testing)\//],
  ['scripts', /^scripts\/|^\.claude\/|^\.github\//],
  ['docs', /^wiki\/|^docs\/|^examples\/|^dummy\/|^\.changes\//],
  ['packages', /^packages\//],
];

/** The area that holds everything no rule claims: still dumped, never dropped. */
export const OTHER_AREA = 'other';

export const areaOf = (path: string): string =>
  AREA_RULES.find(([, rule]) => rule.test(path))?.[0] ?? OTHER_AREA;

/** Threads by area, each area's in path then line order; areas sorted by name. */
export function groupByArea(threads: readonly ReviewThread[]): Map<string, ReviewThread[]> {
  const groups = new Map<string, ReviewThread[]>();
  for (const thread of threads) {
    const area = areaOf(thread.path);
    groups.set(area, [...(groups.get(area) ?? []), thread]);
  }
  const sorted = [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));
  return new Map(
    sorted.map(([area, list]) => [
      area,
      [...list].sort((a, b) => a.path.localeCompare(b.path) || (a.line ?? 0) - (b.line ?? 0)),
    ]),
  );
}

/** One area's threads as the markdown a worker reads: `## <id> — <path>:<line>`, then the body. */
export function areaMarkdown(
  pr: number,
  area: string,
  sha: string,
  threads: readonly ReviewThread[],
): string {
  const n = String(pr);
  const head = `# PR #${n} — ${area}: ${String(threads.length)} open thread(s)\n\nSwept at \`${sha}\`. Verdicts go to \`${area}.verdicts.tsv\`, one line per thread, written as each is decided: \`<threadId>\\t<${VERDICTS.join('|')}>\\t<one-line reply>\`. Resolve after the push that carries the fixes: \`bun run scripts/pr-threads.ts --resolve ${n} <tsv…> --sha <the head your fixes are pushed in>\`.\n\n`;
  const blocks = threads.map(
    (thread) =>
      `## ${thread.id} — ${thread.path}${thread.line === undefined ? '' : `:${String(thread.line)}`}\n\n${thread.body.trim()}\n\n---\n`,
  );
  return `${head}${blocks.join('\n')}`;
}

export const VERDICTS = ['FIX', 'ALREADY', 'DECLINE', 'HANDOFF'] as const;
export type Verdict = (typeof VERDICTS)[number];

export interface VerdictLine {
  readonly id: string;
  readonly verdict: Verdict;
  readonly reply: string;
  /** `<file>:<line>`, for a refusal to point at. */
  readonly at: string;
}

const isVerdict = (word: string): word is Verdict => VERDICTS.some((one) => one === word);

const malformed = (pr: number, at: string, cause: string): Finding => ({
  code: 'X_PR_THREADS_TSV_INVALID',
  cause,
  fix: `bun run scripts/pr-threads.ts --resolve ${String(pr)} ${quoteArg(at.replace(/:\d+$/, ''))} --dry-run   # once line ${at.replace(/^.*:/, '')} reads <PRRT_threadId><TAB><FIX|ALREADY|DECLINE|HANDOFF><TAB><one-line reply>`,
  at,
});

/** One non-blank line as a verdict, or why it is not one; `seen` maps a thread to its first line. */
function verdictLine(
  pr: number,
  text: string,
  at: string,
  seen: ReadonlyMap<string, string>,
): VerdictLine | Finding {
  const [id = '', verdict = '', ...rest] = text.split('\t');
  const reply = rest.join('\t').trim();
  if (!id.startsWith('PRRT_')) return malformed(pr, at, 'the first field is not a PRRT_ thread id');
  if (!isVerdict(verdict))
    return malformed(pr, at, `the verdict is not one of ${VERDICTS.join(', ')} (tab-separated?)`);
  if (reply === '') return malformed(pr, at, 'the reply is empty');
  const first = seen.get(id);
  if (first !== undefined)
    return malformed(pr, at, `${id} already has a verdict at ${first}: a thread gets one reply`);
  return { id, verdict, reply, at };
}

/**
 * Every verdict line in the files, or every malformed one: a sweep posts all or nothing, so one bad
 * line never leaves half the threads answered and the other half to find by hand. Blank lines skip.
 */
export function parseVerdicts(
  pr: number,
  files: readonly { readonly path: string; readonly text: string }[],
): {
  readonly lines: readonly VerdictLine[];
  readonly invalid: readonly Finding[];
} {
  const lines: VerdictLine[] = [];
  const invalid: Finding[] = [];
  const seen = new Map<string, string>();
  for (const file of files) {
    const raws = file.text.split('\n');
    for (const [index, raw] of raws.entries()) {
      const text = raw.replace(/\r$/, '');
      if (text.trim() === '') continue;
      const parsed = verdictLine(pr, text, `${file.path}:${String(index + 1)}`, seen);
      if ('code' in parsed) invalid.push(parsed);
      else {
        seen.set(parsed.id, parsed.at);
        lines.push(parsed);
      }
    }
  }
  return { lines, invalid };
}

/** The reply as posted: the verdict leads, so a reader of the thread sees the decision first. */
export const replyBody = (line: VerdictLine, sha: string | undefined): string =>
  `**${line.verdict}**${sha === undefined ? '' : ` (${sha})`} — ${line.reply}`;
