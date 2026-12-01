// The flash a native form's answer leaves for the next render: one cookie PER SUBMISSION, written
// by the HTTP projection (`native-answer.ts`) and read once by the page that follows
// (`useActionAnswer`). The redirect carries the submission's id (`?x_answer=<id>`) and the cookie's
// name carries it too, so two tabs that post before either reloads each read their own answer.
// Both halves live here so the wire shape has one owner: the writer and the reader cannot drift.

import {
  deleteCookie,
  hasRequest,
  setCookie,
  useRequestContext,
  useRequestCookie,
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

/** The query parameter a native answer's redirect carries: the submission's id. */
export const ACTION_ANSWER_PARAM = 'x_answer';

/** 12 base64url characters: 72 random bits, which a browser cannot guess for another's tab. */
const SUBMISSION_ID = /^[A-Za-z0-9_-]{12}$/;

/** A new submission id, from the platform's random source. */
export function newSubmissionId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(9));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_');
}

const cookieOf = (id: string): string => `${ACTION_ANSWER_COOKIE}_${id}`;

/**
 * `to` with the submission's id on it, or `undefined` when `to` is not a path on this site: a
 * target on another origin cannot read this origin's cookie, so it gets neither id nor flash.
 */
export function withSubmission(to: string, id: string): string | undefined {
  if (!to.startsWith('/') || to.startsWith('//') || to.startsWith('/\\')) return undefined;
  const target = new URL(to, 'http://x.invalid');
  target.searchParams.set(ACTION_ANSWER_PARAM, id);
  return `${target.pathname}${target.search}${target.hash}`;
}

/** Seconds the flash lives unread: long enough for a 303 to be followed, short enough to forget. */
export const ACTION_ANSWER_MAX_AGE = 60;

/** The encoded flash stays well under a browser's 4 KiB per cookie; issues past it are dropped. */
const MAX_ENCODED = 3000;

/** One field's refusal: where (`path`), and which rule with its numbers — never the value, never prose. */
export interface ActionAnswerIssue {
  readonly path: string;
  readonly rule?: string;
  readonly params?: SchemaIssueParams;
}

export type ActionAnswer =
  | { readonly action: string; readonly outcome: 'success' }
  | {
      readonly action: string;
      readonly outcome: 'refusal';
      readonly code: string;
      readonly issues: readonly ActionAnswerIssue[];
      /** `true` when issues were dropped to keep the cookie under its size. */
      readonly truncated: boolean;
    };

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

/** Write the submission's flash on the response to the request in scope. */
export function writeActionAnswer(answer: ActionAnswer, id: string): void {
  setCookie(cookieOf(id), JSON.stringify(fitAnswer(answer)), {
    maxAge: ACTION_ANSWER_MAX_AGE,
    sameSite: 'Lax',
  });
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
  if (outcome === 'success') return { action, outcome };
  const code = Reflect.get(value, 'code');
  if (outcome !== 'refusal' || typeof code !== 'string' || !/^X_[A-Z0-9_]+$/.test(code)) {
    return null;
  }
  const issues = answerIssues(Reflect.get(value, 'issues'));
  return { action, outcome, code, issues, truncated: Reflect.get(value, 'truncated') === true };
}

/**
 * The submission this request follows: the id its URL carries, if it is one we minted. With no
 * request at all (the `llms.txt` pass running a `load`, a job, a task) nobody submitted a form:
 * `null`. A scope derived inside a request is still that request, so it refuses (`X_NO_REQUEST`)
 * rather than answer `null` and leave the flash set.
 */
const submissionOf = (): string | null => {
  if (!hasRequest()) return null;
  const id = useRequestContext().url.searchParams.get(ACTION_ANSWER_PARAM);
  return id !== null && SUBMISSION_ID.test(id) ? id : null;
};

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
