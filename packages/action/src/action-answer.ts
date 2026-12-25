// The flash a native form's answer leaves for the next render: one cookie PER SUBMISSION, written
// by the HTTP projection and read once by the next page. The redirect and cookie name carry the
// submission id, so concurrent tabs read their own answers. Both halves share one wire shape here.

import { isJsonObject, isRedactedKey, readCookies } from '@ultimat3/core';
import { ACTION_ANSWER_PARAM } from '@ultimat3/core/page';
import {
  deleteCookie,
  hasRequest,
  setCookie,
  useRequestContext,
  useRequestCookie,
  useRequestHeader,
} from '@ultimat3/http';
import type { SchemaIssueParams } from '@ultimat3/schema';
import { issueRuleFacts } from '@ultimat3/schema';
import type { AnyAction } from './action';
import { actionName } from './invoke';

/**
 * The cookie name's prefix: each submission's flash is `x_action_answer_<id>`. An app reads the
 * answer through `useActionAnswer`, never by name.
 */
export const ACTION_ANSWER_COOKIE = 'x_action_answer';

/**
 * The shape of a submission id: 12 base64url characters. Minted from 72 random bits, so a page
 * cannot guess another tab's; the reader checks the shape only, never that we minted it.
 */
const SUBMISSION_ID = /^[A-Za-z0-9_-]{12}$/;

/** A new submission id, from the platform's random source. */
export function newSubmissionId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(9));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_');
}

const cookieOf = (id: string): string => `${ACTION_ANSWER_COOKIE}_${id}`;

/** A query pair's name, decoded as `URLSearchParams` would read it; a malformed escape is kept raw. */
const pairName = (pair: string): string => {
  const raw = (pair.split('=', 1)[0] ?? '').replaceAll('+', ' ');
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
};

/**
 * `to` with the submission's id on it, or `undefined` when `to` is not a path on this site: a
 * target on another origin cannot read this origin's cookie, so it gets neither id nor flash.
 * Every other byte of `to` is kept as written, empty segments included (a signed query stays
 * signed): only an `x_answer` pair already there is dropped, and the id's pair is appended before the fragment.
 */
export function withSubmission(to: string, id: string): string | undefined {
  if (!to.startsWith('/') || to.startsWith('//') || to.startsWith('/\\')) return undefined;
  const hashAt = to.indexOf('#');
  const hash = hashAt === -1 ? '' : to.slice(hashAt);
  const beforeHash = hashAt === -1 ? to : to.slice(0, hashAt);
  const queryAt = beforeHash.indexOf('?');
  const path = queryAt === -1 ? beforeHash : beforeHash.slice(0, queryAt);
  const kept =
    queryAt === -1
      ? []
      : beforeHash
          .slice(queryAt + 1)
          .split('&')
          .filter((pair) => pairName(pair) !== ACTION_ANSWER_PARAM);
  return `${path}?${[...kept, `${ACTION_ANSWER_PARAM}=${id}`].join('&')}${hash}`;
}

/** Seconds the flash lives unread: long enough for a 303 to be followed, short enough to forget. */
export const ACTION_ANSWER_MAX_AGE = 60;

/**
 * One encoded flash's octets; issues past it are dropped. A quarter of `ACTION_ANSWER_BUDGET`:
 * submissions that leave one browser at once each write theirs before any sees the others, so
 * the cap per flash is what keeps even several concurrent ones well under a proxy's 8 KiB header.
 */
const MAX_ENCODED = 1024;

/**
 * Octets every unread flash may hold together in the `Cookie` header, the new one included: one
 * browser cookie's worth, so unread submissions never push the header past a proxy's 8 KiB.
 */
export const ACTION_ANSWER_BUDGET = 4096;

/** One field's refusal: where (`path`), and which rule with its numbers — never the value, never prose. */
export interface ActionAnswerIssue {
  readonly path: string;
  readonly rule?: string;
  readonly params?: SchemaIssueParams;
}

export type ActionAnswer =
  | {
      readonly action: string;
      readonly outcome: 'success';
      /**
       * `true` when this post was a copy of one already accepted (`useFormKey`) and wrote nothing.
       * A double click reads it too: the browser showed the answer to its second post.
       */
      readonly repeated?: true;
    }
  | {
      readonly action: string;
      readonly outcome: 'refusal';
      readonly code: string;
      readonly issues: readonly ActionAnswerIssue[];
      /** `true` when issues were dropped to keep the cookie under its size. */
      readonly truncated: boolean;
      /**
       * What the person typed into the fields `native.echo` names, for the page to put back: a
       * browser with no script throws the form away with the page it leaves. Text as it was sent,
       * never validated; a field too long for the flash is absent.
       */
      readonly values?: Readonly<Record<string, string>>;
    };

const textAt = (fields: unknown, name: string): string | undefined => {
  const value = isJsonObject(fields) && Object.hasOwn(fields, name) ? fields[name] : undefined;
  return typeof value === 'string' && value !== '' ? value : undefined;
};

/**
 * The submitted text of the fields `echo` names — a string each, and never one whose name core's
 * redaction table knows for a credential (`password`, `token`, …), whoever listed it. `form` is the
 * body before the schema read it: where `submitted` holds a number or a date, the text it came as.
 */
export function echoedValues(
  submitted: unknown,
  echo: readonly string[],
  form?: unknown,
): Readonly<Record<string, string>> {
  const out: [string, string][] = [];
  for (const name of echo) {
    const value = textAt(submitted, name) ?? textAt(form, name);
    if (value !== undefined && !isRedactedKey(name)) out.push([name, value]);
  }
  return Object.fromEntries(out);
}

/** The issues a refusal carries, read member by member off whatever the error held. */
export function answerIssues(issues: unknown): readonly ActionAnswerIssue[] {
  if (!Array.isArray(issues)) return [];
  const out: ActionAnswerIssue[] = [];
  for (const issue of issues as readonly unknown[]) {
    const path = typeof issue === 'object' && issue !== null ? Reflect.get(issue, 'path') : null;
    if (typeof path !== 'string') continue;
    out.push({ path, ...issueRuleFacts(issue) });
  }
  return out;
}

const encodedLength = (answer: ActionAnswer): number =>
  encodeURIComponent(JSON.stringify(answer)).length;

/** The flash, cut to fit: whole issues dropped from the end, never a half-written one. */
export function fitAnswer(answer: ActionAnswer): ActionAnswer {
  if (answer.outcome === 'success' || encodedLength(answer) <= MAX_ENCODED) return answer;
  let issues = answer.issues;
  while (issues.length > 0 && encodedLength({ ...answer, issues }) > MAX_ENCODED) {
    issues = issues.slice(0, -1);
  }
  return { ...answer, issues, truncated: true };
}

/** `answer` with each of `values` that still fits, in the order the action lists them. */
export function withValues(
  answer: ActionAnswer,
  values: Readonly<Record<string, string>>,
): ActionAnswer {
  if (answer.outcome === 'success') return answer;
  // The reason first, whole: what was typed takes the room it leaves.
  let out = fitAnswer(answer);
  for (const [name, value] of Object.entries(values)) {
    if (out.outcome === 'success') break;
    const next = { ...out, values: { ...out.values, [name]: value } };
    if (encodedLength(next) <= MAX_ENCODED) out = next;
  }
  return out;
}

const FLASH_NAME = new RegExp(`^${ACTION_ANSWER_COOKIE}_[A-Za-z0-9_-]{12}$`);

/** The unread flashes the browser sent, oldest first (the order a browser lists them), with their octets. */
const unreadFlashes = (): readonly { readonly name: string; readonly octets: number }[] =>
  readCookies(useRequestHeader('cookie'))
    .filter(([name]) => FLASH_NAME.test(name))
    .map(([name, value]) => ({
      name,
      octets: name.length + 1 + encodeURIComponent(value).length,
    }));

/**
 * Write the submission's flash on the response to the request in scope. Unread flashes of earlier
 * submissions are cleared, oldest first, until all of them together fit `ACTION_ANSWER_BUDGET`: a
 * tab whose flash was cleared reads `null`, the header never grows without bound.
 */
export function writeActionAnswer(answer: ActionAnswer, id: string): void {
  const value = JSON.stringify(fitAnswer(answer));
  let total = cookieOf(id).length + 1 + encodeURIComponent(value).length;
  const unread = unreadFlashes();
  for (const flash of unread) total += flash.octets;
  for (const flash of unread) {
    if (total <= ACTION_ANSWER_BUDGET) break;
    deleteCookie(flash.name, { sameSite: 'Lax' });
    total -= flash.octets;
  }
  setCookie(cookieOf(id), value, { maxAge: ACTION_ANSWER_MAX_AGE, sameSite: 'Lax' });
}

/** An untrusted cookie value back into an answer, or `null`: it arrived from the browser. */
export function parseActionAnswer(raw: string | null): ActionAnswer | null {
  if (raw === null || raw.length > MAX_ENCODED * 2) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const action = Reflect.get(value, 'action');
  const outcome = Reflect.get(value, 'outcome');
  if (typeof action !== 'string' || action === '') return null;
  if (outcome === 'success') {
    const repeated = Reflect.get(value, 'repeated') === true;
    return repeated ? { action, outcome, repeated } : { action, outcome };
  }
  const code = Reflect.get(value, 'code');
  if (outcome !== 'refusal' || typeof code !== 'string' || !/^X_[A-Z0-9_]+$/.test(code)) {
    return null;
  }
  const issues = answerIssues(Reflect.get(value, 'issues'));
  const truncated = Reflect.get(value, 'truncated') === true;
  const held: unknown = Reflect.get(value, 'values');
  const values = isJsonObject(held)
    ? Object.entries(held).filter((one): one is [string, string] => typeof one[1] === 'string')
    : [];
  const answer = { action, outcome, code, issues, truncated } as const;
  return values.length === 0 ? answer : { ...answer, values: Object.fromEntries(values) };
}

/**
 * The submission this request follows: the id its URL carries, if it has an id's shape. Nothing
 * proves we minted it: a URL naming an id whose cookie holds a well-formed flash reads that flash,
 * so a flash is a hint for the page to draw, never an authenticated fact. With no
 * request at all (the `llms.txt` pass running a `load`, a job, a task) nobody submitted a form:
 * `null`. A scope derived inside a request is still that request, so it refuses (`X_NO_REQUEST`)
 * rather than answer `null` and leave the flash set.
 */
function submissionOf(): string | null {
  if (!hasRequest()) return null;
  const id = useRequestContext().url.searchParams.get(ACTION_ANSWER_PARAM);
  return id !== null && SUBMISSION_ID.test(id) ? id : null;
}

/**
 * The id of the native submission this page follows, or `null`: the `x_answer` its URL carries, the
 * same value the handler saw as `ctx.submission.id` and `native.refusal` as `refusal.submission`.
 * It is how a page reads app state keyed to a submission (a typed-values echo) without a second id
 * or query parameter of its own. Unlike `useActionAnswer` it reads and clears nothing, so a page may
 * ask any number of times. `null` for a URL with no id or one that is not an id's shape, and outside
 * a request. It reads the request's URL, so like `useActionAnswer` it needs the request's own
 * context: inside a scope derived from it (`withChildContext`) it is `X_NO_REQUEST`, not `null`. Nothing proves the framework minted the id (a URL can name any), so state keyed to it
 * is a hint for the page to draw, never an authenticated fact.
 */
export function useSubmissionId(): string | null {
  return submissionOf();
}

/**
 * The answer the last native form submission left, read ONCE: the cookie is cleared on read.
 * Call it from a route's `load` — a header after a stream's first flush is refused. Given an
 * action, only that action's answer: two forms on one page do not read each other's outcome. A
 * page that may not import the action (`app/` → `api/`) names it: `'createPost' satisfies keyof
 * Api['actions']`. `null` on a `static`/`isr` page, which is rendered as nobody and sees no cookie,
 * and `null` outside a request: nobody submitted a form there.
 */
export function useActionAnswer(target?: AnyAction | string): ActionAnswer | null {
  const id = submissionOf();
  if (id === null) return null;
  const answer = parseActionAnswer(useRequestCookie(cookieOf(id)));
  if (answer === null) return null;
  const name = typeof target === 'string' || target === undefined ? target : actionName(target);
  if (name !== undefined && answer.action !== name) return null;
  deleteCookie(cookieOf(id), { sameSite: 'Lax' });
  return answer;
}
