// robots.txt, obeyed by DEFAULT, and ignorable only with a written reason.
//
// Ultimate's users are not all scraping their own accounts. `robots: 'obey'` being the default
// makes the polite thing the thing that happens when nobody decides; `robots: { ignore: reason }`
// makes the impolite thing a sentence somebody has to write, in the diff, next to their name.
// There is no boolean, because `robots: false` is a decision with no author.

import { robotsDisallowed } from './error-throws';
import type { RobotsFetchInit } from './robots-fetch';
import { robotsFetcher } from './robots-fetch';

export type RobotsPolicy = 'obey' | { readonly ignore: string };

export const DEFAULT_ROBOTS_AGENT = 'ultimate-scraper';

export interface RobotsRule {
  readonly allow: boolean;
  readonly path: string;
}

export interface RobotsRules {
  readonly rules: readonly RobotsRule[];
}

/**
 * The `User-agent` groups that apply to `agent`: its own, plus `*` when the file names no group
 * for it. A file that addresses this agent specifically REPLACES the wildcard group, which is
 * what the standard says and what every operator writing a targeted rule expects.
 */
export function parseRobots(text: string, agent: string): RobotsRules {
  const wanted = agent.toLowerCase();
  const groups = new Map<string, RobotsRule[]>();
  let current: string[] = [];
  let inGroup = false;
  // RFC 9309 §2.2: `EOL = CR / LF / CRLF`. Split on LF alone, a CR-only file was one long comment-less
  // line, its rules read as part of the agent's name, and every page was allowed.
  for (const raw of text.split(/\r\n|\r|\n/)) {
    const line = raw.split('#')[0]?.trim() ?? '';
    if (line === '') continue;
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (field === 'user-agent') {
      if (inGroup) current = [];
      inGroup = false;
      const name = value.toLowerCase();
      current.push(name);
      // A group is one from its first line (§5.1): with no rules it allows everything, and the
      // wildcard group does not apply in its place.
      if (!groups.has(name)) groups.set(name, []);
      continue;
    }
    if (field !== 'allow' && field !== 'disallow') continue;
    inGroup = true;
    for (const name of current) {
      const rules = groups.get(name) ?? [];
      // An empty `Disallow:` is the documented spelling of "allow everything", not a rule about
      // the empty path — read as a path it would match every URL and refuse the whole site.
      if (value !== '' || field === 'allow') {
        rules.push({ allow: field === 'allow', path: encodedPath(value) });
      }
      groups.set(name, rules);
    }
  }
  return { rules: groups.get(wanted) ?? groups.get('*') ?? [] };
}

/**
 * RFC 9309 §2.2.2: a rule and a URL path are compared percent-encoded. A rule is the site author's
 * text (`/café`) and a URL's `pathname` arrives encoded (`/caf%C3%A9`), so a raw comparison never
 * matched a non-ASCII rule and the page was fetched. Every character outside printable ASCII is
 * encoded as UTF-8 and every `%xx` upper-cased, on both sides — but an octet of an UNRESERVED
 * character, which is decoded (`%62%61%7A` is `baz`). Printable ASCII is left alone: a rule's `?`,
 * `*` and `$` keep their meaning, which a URL pathname serializer would encode away.
 */
const encodedPath = (text: string): string =>
  text
    .replace(/[^\x21-\x7E]/gu, (char) => encodeURIComponent(char))
    .replace(/%[0-9a-f]{2}/gi, (octet) => {
      const char = String.fromCharCode(Number.parseInt(octet.slice(1), 16));
      return UNRESERVED.test(char) ? char : octet.toUpperCase();
    });

/** RFC 3986 §2.3: encoded or not, these are the same character everywhere in a URL. */
const UNRESERVED = /[A-Za-z0-9\-._~]/;

/**
 * The RFC's own table row: in a QUERY `/` and `:` need no encoding, so `?u=https%3A%2F%2Fx` and
 * `?u=https://x` are one address. In a path `%2F` is a different one, and stays so.
 */
const plainQuery = (text: string): string => {
  const query = text.indexOf('?');
  if (query === -1) return text;
  return text.slice(0, query) + text.slice(query).replaceAll('%3A', ':').replaceAll('%2F', '/');
};

/**
 * `/private/*.pdf$` — the two wildcards robots.txt defines, and no others, matched by WALKING the
 * pattern rather than by compiling one.
 *
 * The rule text is remote: robots.txt belongs to the site being scraped, and `robotsAllows` runs on
 * every navigation and every HTTP-leg request, synchronously, on the worker's only thread. A regex
 * built as `body.split('*').join('.*')` backtracks catastrophically on a non-matching path — a rule
 * with 24 wildcards did not return inside 60s, past `ctx.signal`, the watchdog and the job timeout,
 * all of which are downstream of a `return` that never happens. This walk is O(pattern × path) with
 * no backtracking beyond the LAST star, so the class is removed rather than bounded.
 */
const patternMatches = (pattern: string, path: string): boolean => {
  const anchored = pattern.endsWith('$');
  // Unanchored means "matches a PREFIX of the path", which is the same statement as a full match
  // against the pattern with one more `*` on the end — one code path instead of two.
  const body = anchored ? pattern.slice(0, -1) : `${pattern}*`;
  let p = 0;
  let s = 0;
  let star = -1;
  let resume = 0;
  while (s < path.length) {
    if (p < body.length && body[p] === '*') {
      star = p;
      p += 1;
      resume = s;
      continue;
    }
    if (p < body.length && body[p] === path[s]) {
      p += 1;
      s += 1;
      continue;
    }
    if (star === -1) return false;
    // Only the most recent star is ever retried, which is what keeps this linear per star instead
    // of exponential across all of them.
    p = star + 1;
    resume += 1;
    s = resume;
  }
  while (p < body.length && body[p] === '*') p += 1;
  return p === body.length;
};

/**
 * The rule that decides `rawPath`, or `undefined` when none matches (allowed). Longest match wins,
 * and a tie goes to `Allow` — the rule every major crawler implements. A naive "first disallow
 * wins" reading refuses paths an operator explicitly re-allowed.
 */
export function robotsRuleFor(rules: RobotsRules, rawPath: string): RobotsRule | undefined {
  // §2.2.2: "The /robots.txt URI is implicitly allowed."
  if (rawPath === '/robots.txt') return undefined;
  const path = encodedPath(rawPath);
  const plain = plainQuery(path);
  // As written, or as the same address spelled the other way: a rule never matches LESS for it.
  const matches = (pattern: string): boolean =>
    patternMatches(pattern, path) ||
    (path.includes('?') && patternMatches(plainQuery(pattern), plain));
  let best: RobotsRule | undefined;
  for (const rule of rules.rules) {
    if (!matches(rule.path)) continue;
    const weight = rule.path.length;
    const held = best?.path.length ?? -1;
    if (weight > held || (weight === held && rule.allow)) best = rule;
  }
  return best;
}

export const robotsAllows = (rules: RobotsRules, rawPath: string): boolean =>
  robotsRuleFor(rules, rawPath)?.allow !== false;

export interface RobotsGate {
  /** Throws `X_SCRAPE_ROBOTS_DISALLOWED`, or returns. Called before every navigation. */
  assertAllowed(url: string): Promise<void>;
  /** The reason an `ignore` gate carries, for the run's own record. `undefined` when obeying. */
  readonly ignoredBecause: string | undefined;
}

/**
 * RFC 9309 §2.3.1.4: the file could not be obtained because of a server or network error — a 5xx,
 * a 429, a refused connection, a deadline. The standard's answer is COMPLETE DISALLOW, and it is
 * a different answer from `undefined` (a 4xx: the file is unavailable, so there are no rules).
 * `unreachable` says why, for the log; nothing branches on its text.
 */
export interface RobotsUnreachable {
  readonly unreachable: string;
}

/** The file's text, `undefined` for no file (no rules), or unreachable (no access). */
export type RobotsAnswer = string | undefined | RobotsUnreachable;

export type RobotsFetch = (robotsUrl: string) => Promise<RobotsAnswer>;

export interface RobotsGateInit extends RobotsFetchInit {
  readonly policy: RobotsPolicy;
  readonly agent?: string | undefined;
  /** A caller-supplied read. With none, `robotsFetcher` builds the deadlined, capped default. */
  readonly fetchText?: RobotsFetch | undefined;
}

/** What the gate holds per origin: the rules, or the standard's complete disallow. */
type Verdict = RobotsRules | 'unreachable';

const verdictOf = (answer: RobotsAnswer, agent: string): Verdict => {
  if (answer === undefined) return { rules: [] };
  if (typeof answer === 'string') return parseRobots(answer, agent);
  return 'unreachable';
};

/**
 * One fetch of `/robots.txt` per ORIGIN per run, cached. A gate that re-fetched per navigation
 * would triple the request count of every scrape it protects.
 *
 * A MISSING robots.txt (a 4xx, a redirect chain past the cap) is no restrictions — the standard's
 * own answer. An UNREACHABLE one (5xx, 429, a network error, a deadline, a read that rejects) is
 * complete disallow (RFC 9309 §2.3.1.4), and is NOT cached: the next navigation to the origin asks
 * again, so a run behind a flaky CDN recovers the moment the file answers instead of failing for
 * the rest of the run — and an origin cannot shed its own rules by answering 503 once.
 */
export function robotsGate(init: RobotsGateInit): RobotsGate {
  if (init.policy !== 'obey') {
    return { assertAllowed: () => Promise.resolve(), ignoredBecause: init.policy.ignore };
  }
  const agent = init.agent ?? DEFAULT_ROBOTS_AGENT;
  const read = init.fetchText ?? robotsFetcher(init);
  const cache = new Map<string, Promise<Verdict>>();
  return {
    ignoredBecause: undefined,
    async assertAllowed(url: string): Promise<void> {
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return;
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
      const origin = parsed.origin;
      let pending = cache.get(origin);
      if (pending === undefined) {
        // A caller-supplied read that rejects has not produced a file, and "could not ask" is
        // the unreachable case, not the missing one.
        const fresh = read(`${origin}/robots.txt`).then(
          (answer) => verdictOf(answer, agent),
          (): Verdict => 'unreachable',
        );
        pending = fresh;
        cache.set(origin, fresh);
        // Concurrent navigations still share the one in-flight read; only a settled unreachable
        // verdict is evicted, and only if no later read has replaced it.
        void fresh.then((verdict) => {
          if (verdict === 'unreachable' && cache.get(origin) === fresh) cache.delete(origin);
        });
      }
      const verdict = await pending;
      if (verdict === 'unreachable') throw robotsDisallowed(url, agent);
      const rule = robotsRuleFor(verdict, `${parsed.pathname}${parsed.search}`);
      if (rule?.allow === false) throw robotsDisallowed(url, agent, rule.path);
    },
  };
}
