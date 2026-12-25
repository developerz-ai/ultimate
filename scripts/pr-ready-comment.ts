// The newest ordinary comment by a person on a pull request, and whether whoever merges has named
// it as read. Such a comment is no check, no review and no thread: it cannot be resolved, so nothing
// else in `pr-ready` counts it, and a request to hold the merge was merged past three times.

// why: the LEAF module, never the `@ultimat3/cli` barrel, as in ./pr-ready-verdict.
import { quoteArg } from '../packages/cli/src/shell-quote';
import { field, text } from './lib/gh-graphql';
import type { Finding } from './lib/log';
import { ScriptError } from './lib/script-error';

export interface PrComment {
  /** The digits of its link, `#issuecomment-<id>`: what `--read` takes. */
  readonly id: string;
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

/** The fields of one comment, for a GraphQL document. */
export const COMMENT_NODES =
  'pageInfo{hasPreviousPage startCursor} nodes{url createdAt authorAssociation author{login __typename} body}';

/** When the line a finding hands over may be run. */
const WHEN = 'once you have read it and it asks for nothing that is still open';
/** Characters of a comment a finding prints; past them it links to the rest. */
const SHOWN = 1_200;

/**
 * The last of `nodes`, oldest first, that a person wrote. Only GitHub's own `Bot` is left out: an
 * account deleted since has no author, and what it asked for still stands.
 */
export function newestByPerson(
  nodes: readonly unknown[],
  refuse: (cause: string) => Error,
): PrComment | undefined {
  const byPeople = nodes.filter((one) => field(one, 'author', '__typename') !== 'Bot');
  const node = byPeople.at(-1);
  if (node === undefined) return undefined;
  const url = text(field(node, 'url'));
  const id = /#issuecomment-(\d+)$/.exec(url)?.[1];
  if (id === undefined) throw refuse(`a comment's link names no id (${url || 'no link'})`);
  return {
    id,
    login: text(field(node, 'author', 'login')) || 'ghost',
    association: text(field(node, 'authorAssociation')),
    at: text(field(node, 'createdAt')),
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

/** Refused until `--read` names the newest comment by a person; a later one is a new question. */
export function commentFindings(
  n: string,
  comment: PrComment | undefined,
  options: CommentOptions,
): Finding[] {
  if (comment === undefined || comment.id === options.read) return [];
  const other = options.read === undefined ? '' : ` (--read ${options.read} is another comment)`;
  const above =
    comment.earlier === 0
      ? ''
      : `. People wrote ${String(comment.earlier)} before it: gh pr view ${n} --comments`;
  const who = `${comment.login} (${comment.association.toLowerCase() || 'no association'})`;
  return [
    {
      code: 'X_PR_COMMENT_UNREAD',
      cause: `the newest comment by a person on #${n} is not named as read${other}. A comment is no check and no thread, so a request to hold the merge would go unseen; one from your own account counts, because people and agents may share it. It is comment ${comment.id} by ${who}, ${comment.at}: ${quoted(comment)}${above}`,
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
    cause: '--read takes the id of one comment, the digits the refusal prints',
    fix: 'bun run scripts/pr-ready.ts <number>   # it prints the newest comment and its id',
  });
}
