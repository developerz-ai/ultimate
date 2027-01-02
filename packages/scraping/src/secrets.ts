// Secrets in a browser run, and the one place this package decides what may leave it.
//
// A scrape logs in. That means a password crosses this package on its way into a form field, and
// there are exactly three ways it gets out: an event stream, a log line, and — the one nobody
// remembers — a SCREENSHOT of the filled form. The first two are solved by carrying the value in
// core's `Secret` box, which renders `[redacted]` through `String`, `JSON.stringify` and the
// logger. The third is not, because pixels cannot be redacted after the fact.

import type { Secret } from '@ultimat3/core';
import { renderFixShellArg, revealSecret, secret, UltimateError } from '@ultimat3/core';
import type { PageDialog } from './dialogs';
import type { ConsoleLine, NetworkEntry, PageError } from './rings';
import { cutAt } from './rings';
import { finderOf, needlesOf } from './secret-search';

export interface ScrapeSecrets {
  readonly names: readonly string[];
  /** The boxed value. Reading it out is `revealSecret()`, one greppable call site. */
  get(name: string): Secret;
  /**
   * Add a value this run learned MID-RUN to the redaction set: a prompt answer, the credentials
   * of the exit it dials, the connect URL of the browser it rented, a bearer the body read off a
   * page. It has no name and cannot be read back — it exists only so `page.html()`, the rings and
   * the failure artifact never carry it. The same floor applies: shorter than
   * `MIN_REDACTABLE_LENGTH` is not redacted.
   */
  conceal(value: string): void;
}

/**
 * Names only ever reach a job payload — the values are resolved in the worker, per attempt, from
 * the environment. A queue row that carried the value would put a bank password in a durable
 * table, in the outbox, and in every `x jobs show` an operator runs.
 */
export type SecretResolver = (name: string) => string | undefined;

const fromEnvironment: SecretResolver = (name) => Bun.env[name];

export function secretBag(
  names: readonly string[],
  resolve: SecretResolver = fromEnvironment,
): ScrapeSecrets {
  const boxed = new Map<string, Secret>();
  const learned = new Set<string>();
  for (const name of names) {
    const value = resolve(name);
    if (value === undefined || value === '') {
      throw new UltimateError({
        code: 'X_ENV_MISSING',
        cause: `scrape secret "${name}" is declared and the environment has no value for it`,
        fix: `printf '%s=%s\\n' ${renderFixShellArg(name, '<the secret name>')} '<its value>' >> .env.local   # or drop "${name}" from secrets: on the scrape() definition`,
        meta: { name },
      });
    }
    boxed.set(name, secret(value, name));
  }
  const bag: ScrapeSecrets = {
    names: [...names],
    conceal(value: string): void {
      if (value !== '') learned.add(value);
    },
    get(name: string): Secret {
      const found = boxed.get(name);
      if (found === undefined) {
        throw new UltimateError({
          code: 'X_ENV_MISSING',
          cause: `scrape secret "${name}" was read and never declared`,
          fix: `secrets: [${JSON.stringify(name)}]   // on the scrape() definition — a run resolves only what it declares`,
          meta: { name },
        });
      }
      return found;
    },
  };
  concealed.set(bag, learned);
  return bag;
}

/**
 * The values `conceal()` was handed, by bag — module-private, so the only way out of a bag is
 * still `revealSecret(secrets.get(name))` for a DECLARED name. A `ScrapeSecrets` built by hand has
 * no entry here and redacts its declared names alone.
 */
const concealed = new WeakMap<ScrapeSecrets, ReadonlySet<string>>();

export const SECRET_PLACEHOLDER = '[redacted]';

/**
 * The floor, and it is a real hole rather than an implementation detail: a secret shorter than
 * this is NOT redacted.
 *
 * A three-character value is a substring of ordinary prose — a PIN of `123` would blank every
 * price, every id and every timestamp fragment on the page, and an artifact redacted into
 * unreadability is one nobody can diagnose from. So the bound is deliberate, and the answer for a
 * genuinely short credential is that it must not be one: `page.type(selector, secrets.get(name))`
 * still TAINTS the page whatever the length, so `screenshot()` and `pdf()` are refused either way.
 * Only the by-value text pass below skips it. Exported so a caller can check rather than discover.
 */
export const MIN_REDACTABLE_LENGTH = 4;

/**
 * Redaction BY VALUE, over the text this package hands back or persists. Name-based redaction only
 * catches a secret travelling under a name somebody remembered to list, and a password pasted into
 * a query string travels under none.
 *
 * The four surfaces, and they are the four callers below — page HTML (`safeHtml`), a console line
 * (`safeConsole`), a request URL (`safeNetwork`) and a thrown message (`safePageErrors`), plus the
 * HTTP leg's own `X_SCRAPE_HTTP_FAILED` cause, which redacts at its throw site in `http.ts`
 * because the body is gone by the time anything else could. Three of those had NO caller until
 * 2026-08-24 while this header claimed all four.
 *
 * The error a run ends with is redacted where it leaves the run (`safe-failure.ts`). What is still
 * NOT, stated rather than implied: an error the body caught and wrote down itself, a value shorter than
 * `MIN_REDACTABLE_LENGTH`, and pixels — which is why a secret TAINTS the page and captures are
 * refused outright.
 *
 * However a value is written (`secret-spellings.ts`), each looked for in the text as it was: a
 * secret that contains another one, or begins inside it, does not leave its tail behind.
 */
export function redactSecrets(text: string, secrets: ScrapeSecrets | undefined): string {
  return redactorOf(secrets)?.(text) ?? text;
}

/** `redactSecrets` for many texts of one bag, or nothing when that bag has no value to redact. */
export function redactorOf(
  secrets: ScrapeSecrets | undefined,
): ((text: string) => string) | undefined {
  if (secrets === undefined) return undefined;
  const values = secrets.names.map((name) => revealSecret(secrets.get(name)));
  const needles = [...new Set([...values, ...(concealed.get(secrets) ?? [])])]
    .filter((value) => value.length >= MIN_REDACTABLE_LENGTH)
    .flatMap((value) => needlesOf(value, MIN_REDACTABLE_LENGTH));
  if (needles.length === 0) return undefined;
  const find = finderOf(needles);
  return (text) => replaced(text, find);
}

/**
 * Whether that stretch is of a placeholder that stands there already. A text may pass here twice, as
 * a refused request's does and a failure's that `recover` read, and a value may be a part of this word.
 */
const isPlaceholder = (text: string, from: number, to: number): boolean => {
  const start = Math.max(0, from - SECRET_PLACEHOLDER.length + 1);
  const at = text.slice(start, to + SECRET_PLACEHOLDER.length).indexOf(SECRET_PLACEHOLDER) + start;
  return at >= start && at <= from && to <= at + SECRET_PLACEHOLDER.length;
};

/**
 * `text` with one placeholder for each stretch the values cover, those that overlap taken as one.
 * All are found before any is replaced: replaced one after another, the first hid the rest of a
 * longer one. A text held to its cap may have been cut THROUGH a value, and what is left of it is no
 * whole value to look for: so the beginning of one, at the cut, goes as well. The mark of a cut is
 * looked through too: a page may write one itself.
 */
function replaced(text: string, find: ReturnType<typeof finderOf>): string {
  const cut = cutAt(text);
  const stretches = [
    ...find(text, false),
    ...(cut === undefined ? [] : find(text.slice(0, cut), true)),
  ];
  let out = '';
  let done = 0;
  for (const { from, to } of stretches.sort((a, b) => a.from - b.from)) {
    if (isPlaceholder(text, from, to)) continue;
    if (from >= done) out += text.slice(done, from) + SECRET_PLACEHOLDER;
    done = Math.max(done, to);
  }
  return out + text.slice(done);
}

/**
 * The bounded tails, redacted on the way OUT of the page vocabulary rather than on the way into
 * the ring. A driver fills its rings from the browser's own events, and a `type()` that has not
 * happened yet cannot redact a line already recorded — so the pass belongs where the entries are
 * read, which is also the one place every driver shares.
 *
 * Each returns the entry UNCHANGED when nothing matched, and the very list when a run has nothing
 * to redact.
 */
const redacted = <T>(
  entries: readonly T[],
  secrets: ScrapeSecrets | undefined,
  ...fields: readonly (keyof T)[]
): readonly T[] => {
  const clean = redactorOf(secrets);
  if (clean === undefined) return entries;
  return entries.map((entry) => {
    const safe = fields.flatMap((field) => {
      const text = entry[field];
      const next = typeof text === 'string' ? clean(text) : text;
      return next === text ? [] : [[field, next]];
    });
    return safe.length === 0 ? entry : { ...entry, ...Object.fromEntries(safe) };
  });
};

export const safeConsole = (
  lines: readonly ConsoleLine[],
  secrets: ScrapeSecrets | undefined,
): readonly ConsoleLine[] => redacted(lines, secrets, 'text');

/** A password pasted into a query string is the case name-based redaction cannot see at all. */
export const safeNetwork = (
  entries: readonly NetworkEntry[],
  secrets: ScrapeSecrets | undefined,
): readonly NetworkEntry[] => redacted(entries, secrets, 'url');

/** The stack too: a framework that prints the argument it threw on puts the value in both. */
export const safePageErrors = (
  errors: readonly PageError[],
  secrets: ScrapeSecrets | undefined,
): readonly PageError[] => redacted(errors, secrets, 'message', 'stack');

/** A site that quotes the credential back at its visitor does it in an alert as well. */
export const safeDialogs = (
  dialogs: readonly PageDialog[],
  secrets: ScrapeSecrets | undefined,
): readonly PageDialog[] => redacted(dialogs, secrets, 'message');

/** Where an `<input` tag opens. Its end is found by `inputTagEnd`, never by `[^>]*>`. */
const INPUT_OPEN = /<input\b/gi;
/** `type=password`, quoted either way or bare. */
const PASSWORD_TYPE = /\btype\s*=\s*(?:"password"|'password'|password)(?=[\s/>])/i;
const VALUE_ATTR = /\bvalue\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]*)/gi;
const SPACE = /\s/;

/**
 * The index just past the `>` that closes the tag whose attributes start at `from`, or
 * `html.length` when nothing closes it. Read as HTML reads it: a quote opens a value only straight
 * after `=`, and a `>` inside that value is the value's text — `[^>]*>` stopped there, leaving
 * `type=password` outside the match (`<input pattern="(?=.*>)" type="password" value="…">`).
 */
function inputTagEnd(html: string, from: number): number {
  let at = from;
  while (at < html.length) {
    const char = html.charAt(at);
    if (char === '>') return at + 1;
    at += 1;
    if (char !== '=') continue;
    while (at < html.length && SPACE.test(html.charAt(at))) at += 1;
    const quote = html.charAt(at);
    if (quote !== '"' && quote !== "'") continue;
    const close = html.indexOf(quote, at + 1);
    if (close < 0) return html.length;
    at = close + 1;
  }
  return html.length;
}

/**
 * `<input type="password" value="hunter2">` -> `value=""`, whatever the value happened to be —
 * and whatever ORDER the site wrote the attributes in.
 *
 * One regex over the whole tag required `type` to precede `value`, so `<input value="hunter2"
 * type="password">` came through untouched. Attribute order is the site's choice, and
 * `saveFailureArtifact` writes `page.html()` to object storage on every failed run: a
 * server-rendered password on a reversed-attribute form was durably persisted. So: find the TAG
 * first, then rewrite `value` inside it. One pass, each character read once: an unclosed tag runs
 * to the end of the page and ends the scan, so a page of them cannot make it quadratic.
 */
export function blankPasswordFields(html: string): string {
  let out = '';
  let done = 0;
  INPUT_OPEN.lastIndex = 0;
  for (let open = INPUT_OPEN.exec(html); open !== null; open = INPUT_OPEN.exec(html)) {
    const end = inputTagEnd(html, INPUT_OPEN.lastIndex);
    const tag = html.slice(open.index, end);
    out += html.slice(done, open.index);
    out += PASSWORD_TYPE.test(tag) ? tag.replaceAll(VALUE_ATTR, 'value=""') : tag;
    done = end;
    INPUT_OPEN.lastIndex = end;
  }
  return out + html.slice(done);
}

/** Both passes, in the order that matters: value redaction first, then the structural blank. */
export const safeHtml = (html: string, secrets: ScrapeSecrets | undefined): string =>
  blankPasswordFields(redactSecrets(html, secrets));
