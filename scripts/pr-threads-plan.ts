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
  const head = `# PR #${n} — ${area}: ${String(threads.length)} open thread(s)\n\nSwept at \`${sha}\`. Verdicts go to \`${area}.verdicts.tsv\`, one line per thread, written as each is decided: \`<threadId>\\t<${VERDICTS.join('|')}>\\t<one-line reply>\`. Its first line is \`# head <40-hex sha>\`: the pushed head the fixes were verified on. Resolved only while that is the PR's head: \`bun run scripts/pr-threads.ts --resolve ${n} <tsv…>\`.\n\n`;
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

/** A verdict file's first line: the head its fixes were verified on, a full sha, never a prefix. */
const HEAD_LINE = /^#\s*head\s+([0-9a-f]{40})\s*$/i;

/** The file's lines with its header set to `sha`, or `undefined` when it holds no verdict row. */
export function stampHead(text: string, sha: string): string | undefined {
  const rows = text.split('\n').map((raw) => raw.replace(/\r$/, ''));
  const first = rows.findIndex((row) => row.trim() !== '');
  if (first === -1) return undefined;
  const body = rows.slice(first + (rows[first]?.trimStart().startsWith('#') ? 1 : 0));
  if (body.every((row) => row.trim() === '')) return undefined;
  return [`# head ${sha.toLowerCase()}`, ...body].join('\n');
}

/**
 * A header's repair, as one portable command: `--stamp` rewrites or inserts it. The head is the
 * checkout the fixes were verified in (`git rev-parse HEAD`), never the PR's latest, which a push
 * may have moved past what anyone checked — `--resolve` then refuses unless the two agree. Every
 * file of the set is stamped and dry-run together: one mended alone could pass while the set fails.
 */
const headless = (
  pr: number,
  paths: readonly string[],
  at: string,
  cause: string,
  conflict: boolean,
): Finding => {
  const n = String(pr);
  const all = paths.map(quoteArg).join(' ');
  const when = conflict
    ? 'only in a pushed checkout where you re-verify the fixes of EVERY file (the files disagree, so some were checked on other code); then'
    : 'only in the pushed checkout where every fix in them was verified; then';
  return {
    code: 'X_PR_THREADS_TSV_INVALID',
    cause,
    fix: `bun run scripts/pr-threads.ts --stamp ${all} --head "$(git rev-parse HEAD)"   # ${when} bun run scripts/pr-threads.ts --resolve ${n} ${all} --dry-run`,
    at,
  };
};

/** An edit instruction, never a command: a TSV row's own shape is not valid shell. */
export const EMPTY_EDIT = (path: string): string =>
  `edit ${path}: add one tab-separated line per decided thread, e.g. "PRRT_kwDOexample<TAB>FIX<TAB>fixed in scripts/x.ts", then stamp it with --stamp`;

/** A file with no verdict row: nothing to bind or post, so it leaves the set. */
const emptyFile = (pr: number, paths: readonly string[], path: string): Finding => {
  const rest = paths.filter((one) => one !== path).map(quoteArg);
  return {
    code: 'X_PR_THREADS_TSV_INVALID',
    cause: `${path} holds no verdict rows, so it binds nothing and posts nothing`,
    fix:
      rest.length === 0
        ? EMPTY_EDIT(path)
        : `bun run scripts/pr-threads.ts --resolve ${String(pr)} ${rest.join(' ')} --dry-run   # without the empty file`,
    at: `${path}:1`,
  };
};

/**
 * Every verdict line in the files, or every malformed one: a sweep posts all or nothing, so one bad
 * line never leaves half the threads answered and the other half to find by hand. Blank lines skip.
 * Each file opens with `# head <sha>`, the head its fixes were verified on; every file names the
 * same one, which is `head` — a binding no flag can retarget.
 */
export function parseVerdicts(
  pr: number,
  files: readonly { readonly path: string; readonly text: string }[],
): {
  readonly lines: readonly VerdictLine[];
  readonly invalid: readonly Finding[];
  readonly head: string | undefined;
} {
  const lines: VerdictLine[] = [];
  const invalid: Finding[] = [];
  const seen = new Map<string, string>();
  let head: { readonly sha: string; readonly path: string } | undefined;
  const paths = files.map((file) => file.path);
  for (const file of files) {
    const raws = file.text.split('\n');
    const first = raws.findIndex((raw) => raw.trim() !== '');
    const opening = (raws[first] ?? '').replace(/\r$/, '');
    const sha = HEAD_LINE.exec(opening)?.[1]?.toLowerCase();
    const at = `${file.path}:${String(Math.max(first, 0) + 1)}`;
    if (stampHead(file.text, sha ?? '0'.repeat(40)) === undefined) {
      invalid.push(emptyFile(pr, paths, file.path));
      continue;
    }
    if (sha === undefined)
      invalid.push(
        headless(
          pr,
          paths,
          at,
          `${file.path} does not open with \`# head <40-hex sha>\`, the pushed head its fixes were verified on, so nothing binds its verdicts to code`,
          false,
        ),
      );
    else if (head === undefined) head = { sha, path: file.path };
    else if (head.sha !== sha)
      invalid.push(
        headless(
          pr,
          paths,
          at,
          `${file.path} was verified on ${sha} but ${head.path} on ${head.sha}: one sweep resolves against one head`,
          true,
        ),
      );
    for (const [index, raw] of raws.entries()) {
      // The head line, well-formed or not, is the head's to judge: one finding, not two.
      if (index === first && raw.trimStart().startsWith('#')) continue;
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
  return { lines, invalid, head: invalid.length === 0 ? head?.sha : undefined };
}

/** The reply as posted: the verdict leads, so a reader of the thread sees the decision first. */
export const replyBody = (line: VerdictLine, sha: string | undefined): string =>
  `**${line.verdict}**${sha === undefined ? '' : ` (${sha})`} — ${line.reply}`;
