// What a person wrote last on a pull request — a comment, the text of a review, a thread they
// opened — and whether whoever merges has named it as read. Nothing else in `pr-ready` counts it: a
// comment cannot be resolved, reviews are asked of bots alone, and anybody can resolve a thread. A
// request to hold merges stood as a comment, and three merges went past it.

// why: the LEAF module, never the `@ultimat3/cli` barrel, as in ./pr-ready-verdict.
import { quoteArg } from '../packages/cli/src/shell-quote';
import { field, list, text } from './lib/gh-graphql';
import type { Finding } from './lib/log';
import { ScriptError } from './lib/script-error';

export interface PrComment {
  /** The digits at the end of its link: what `--read` takes. */
  readonly id: string;
  readonly what: 'comment' | 'review' | 'thread';
  readonly login: string;
  /** What the author is to this repository, as GitHub says it: `MEMBER`, `CONTRIBUTOR`, `NONE`. */
  readonly association: string;
  readonly at: string;
  readonly url: string;
  readonly body: string;
  /** How many a person wrote before it: naming the newest says those are read too. */
  readonly earlier: number;
}

export interface CommentOptions {
  readonly withoutReview: boolean;
  /** The comment `--read` named. */
  readonly read?: string | undefined;
}

/** What a GraphQL document asks of whatever a person may have written. */
export const SAID = 'url createdAt authorAssociation author{login __typename} body';
export const COMMENT_NODES = `pageInfo{hasPreviousPage startCursor} nodes{${SAID}}`;

/** When the line a finding hands over may be run. */
const WHEN = 'once you have read it and it asks for nothing that is still open';
/** Characters of it a finding prints; past them it links to the rest. */
const SHOWN = 1_200;

/** Where people write on a pull request, as GitHub answers it. */
export interface Said {
  readonly comments: readonly unknown[];
  readonly reviews: readonly unknown[];
  readonly threads: readonly unknown[];
}

/** What a link's fragment says it is; the digits after it are the id. */
const KINDS = {
  'issuecomment-': 'comment',
  'pullrequestreview-': 'review',
  discussion_r: 'thread',
} as const;
const LINK = /#(issuecomment-|pullrequestreview-|discussion_r)(\d+)$/;

/** A review is said when it is submitted, which can be long after it was begun. */
const saidAt = (node: unknown): string =>
  text(field(node, 'submittedAt')) || text(field(node, 'createdAt'));

/** Every inline reply posts a review with no text, and one still `PENDING` is not submitted. */
const asks = (review: unknown): boolean => {
  const state = text(field(review, 'state'));
  return (
    state === 'CHANGES_REQUESTED' || (state !== 'PENDING' && text(field(review, 'body')) !== '')
  );
};

/**
 * The newest comment, review with a text, or opening of a thread that a person wrote. Only GitHub's
 * own `Bot` is left out: an account deleted since has no author, and what it asked for still stands.
 * A thread counts by who opened it, resolved or not: whoever resolved it may not be who asked.
 */
export function newestByPerson(
  said: Said,
  refuse: (cause: string) => Error,
): PrComment | undefined {
  const opened = said.threads.flatMap((thread) => list(field(thread, 'opened', 'nodes')));
  const byPeople = [...said.comments, ...said.reviews.filter(asks), ...opened]
    .filter((one) => field(one, 'author', '__typename') !== 'Bot')
    .sort((a, b) => (saidAt(a) < saidAt(b) ? -1 : saidAt(a) > saidAt(b) ? 1 : 0));
  // Without its time nobody knows whether it is the newest, so it is the one to name, not the last.
  const untimed = byPeople.find((one) => saidAt(one) === '');
  if (untimed !== undefined)
    throw refuse(
      `something a person wrote carries no time: ${text(field(untimed, 'url')) || 'no link'}`,
    );
  const node = byPeople.at(-1);
  if (node === undefined) return undefined;
  const url = text(field(node, 'url'));
  const [, kind, id] = LINK.exec(url) ?? [];
  if (kind === undefined || id === undefined)
    throw refuse(`the link of what a person wrote names no id: ${url || 'no link'}`);
  return {
    id,
    what: KINDS[kind as keyof typeof KINDS],
    login: text(field(node, 'author', 'login')) || 'ghost',
    association: text(field(node, 'authorAssociation')),
    at: saidAt(node),
    url,
    body: text(field(node, 'body')),
    earlier: byPeople.length - 1,
  };
}

/**
 * The comment as one quoted line. Anybody may comment on a public repository: a control character
 * would move a terminal's cursor over the verdict, and an invisible one hide words from the reader.
 */
function quoted(comment: PrComment): string {
  const line = comment.body.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
  const more = line.length - SHOWN;
  return more <= 0
    ? JSON.stringify(line)
    : `${JSON.stringify(line.slice(0, SHOWN))} and ${String(more)} more characters: ${comment.url}`;
}

/** Refused until `--read` names what a person wrote last; anything later is a new question. */
export function commentFindings(
  n: string,
  comment: PrComment | undefined,
  options: CommentOptions,
): Finding[] {
  if (comment === undefined || comment.id === options.read) return [];
  const other = options.read === undefined ? '' : ` (--read ${options.read} is something else)`;
  const above =
    comment.earlier === 0
      ? ''
      : `. People wrote ${String(comment.earlier)} before it: gh pr view ${n} --comments, and its threads`;
  const who = `${comment.login} (${comment.association.toLowerCase() || 'no association'})`;
  return [
    {
      code: 'X_PR_COMMENT_UNREAD',
      cause: `what a person wrote last on #${n} is not named as read${other}. A comment, a review by a person or a thread somebody resolved counts nowhere else, so a request to hold the merge would go unseen; what your own account wrote counts, because people and agents may share it. It is ${comment.what} ${comment.id} by ${who}, ${comment.at}: ${quoted(comment)}${above}`,
      fix: options.withoutReview
        ? `bun run scripts/pr-ready.ts ${quoteArg(n)} --without-review --read ${quoteArg(comment.id)}   # ${WHEN}`
        : `bun run scripts/pr-ready.ts ${quoteArg(n)} --read ${quoteArg(comment.id)}   # ${WHEN}`,
    },
  ];
}

/** `--read`'s value: the digits of one comment, or the refusal of anything else. */
export function readTheComment(value: string | boolean | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'string' && /^\d+$/.test(value)) return value;
  throw new ScriptError({
    code: 'X_CLI_BAD_FLAG',
    cause: '--read takes one id, the digits the refusal prints',
    fix: 'bun run scripts/pr-ready.ts <number>   # it prints what a person wrote last, and its id',
  });
}
