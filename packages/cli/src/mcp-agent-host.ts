// The CLI's answers to `@ultimat3/mcp`'s `DevAgentHost`, each from the command that already owns
// the question: `docs.search` is `x docs`, `db.explain`'s production refusal is `x explain`'s,
// `requests.statements` is `x dev`'s ledger read off its own `/_x/timeline`, and `verify.narrow` is
// `x verify --changed`'s planner asked about one file. Nothing here is a second implementation.

// why: Bun has no path API; an MCP `file` argument may be absolute or `./`-led, the planner reads
// app-relative POSIX paths.
import { relative, resolve } from 'node:path';
import { NotImplementedError, renderFixShellArg, UltimateError } from '@ultimat3/core';
import { wikiHeadings } from '@ultimat3/manifest';
import { docsCommand } from './cmd-docs';
import type { Runner } from './exec';
import { readsAsProduction } from './mcp-db-target';
import type { JsonValue } from './output';
import type { ParsedArgs } from './parse';
import type { DevServices, Env } from './runtime-bindings';
import { planChangedSteps } from './verify-changed';
import { readChangedFacts } from './verify-changed-facts';
import { VERIFY_STEP_NAMES } from './verify-step';

/**
 * `x explain`'s own rule (`cmd-explain.ts`): an embedded database is always a dev one, an external
 * one is planned only where the environment does not read as production. `db.explain` with
 * `analyze: true` executes the statement, so it inherits the refusal whole — and its code.
 */
export function assertExplainTarget(services: DevServices, env: Env): void {
  if (services.db.mode !== 'external' || !readsAsProduction(env)) return;
  throw new UltimateError({
    code: 'X_EXPLAIN_PRODUCTION_DATABASE',
    cause:
      'DATABASE_URL names an external database and this environment reads as production, where db.explain would plan — and with analyze, run — the statement for real',
    fix: 'env -u DATABASE_URL x mcp serve --transport stdio   # db.explain then plans on the embedded dev database; for production data, a staging restore with ULTIMATE_ENV=staging',
  });
}

/** Characters of one wiki page an agent is handed at once: `Upgrading` whole is about 170,000 tokens. */
export const WIKI_PAGE_LIMIT = 24_000;
const isRecord = (value: JsonValue): value is { readonly [key: string]: JsonValue } =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const WHOLE_PAGE = /^wiki\.[^#]+$/;

/** How the rest of a long opening is named: `wiki.Upgrading#opening-2`, and on. The first is the page. */
const OPENING_PART = /^((?:wiki\.)?[^#\s]+)#opening-([2-9]|[1-9]\d+)$/;

/**
 * An opening in parts an agent can be handed, each of whole lines. One line over the limit by itself
 * is cut where the limit falls, so every part moves on.
 */
function openingParts(opening: string): readonly string[] {
  const parts: string[] = [];
  let from = 0;
  while (opening.length - from > WIKI_PAGE_LIMIT) {
    // One character over the limit, so a line that ends exactly on it is kept whole.
    const line = opening.lastIndexOf('\n', from + WIKI_PAGE_LIMIT);
    const cut = line > from ? line : from + WIKI_PAGE_LIMIT;
    parts.push(opening.slice(from, cut));
    from = line > from ? cut + 1 : cut;
  }
  return [...parts, opening.slice(from)];
}

/** A page too long to hand over at once: its opening, in parts, and the topic of every section. */
interface LongPage {
  readonly match: { readonly [key: string]: JsonValue };
  readonly topic: string;
  readonly parts: readonly string[];
  readonly sections: readonly string[];
}

function longPage(match: JsonValue): LongPage | undefined {
  if (!isRecord(match)) return undefined;
  const { topic, text } = match;
  if (typeof topic !== 'string' || typeof text !== 'string') return undefined;
  if (text.length <= WIKI_PAGE_LIMIT || !WHOLE_PAGE.test(topic)) return undefined;
  const headings = wikiHeadings(text).filter(({ level }) => level === 2 || level === 3);
  const opening = text.split('\n').slice(0, headings[0]?.line).join('\n').trimEnd();
  return {
    match,
    topic,
    parts: openingParts(opening),
    sections: headings.map(({ anchor }) => `${topic}#${anchor}`),
  };
}

const partTopic = (topic: string, part: number): string => `${topic}#opening-${String(part)}`;

/**
 * A long page as its opening and the topic of every section, each of which this tool answers WHOLE:
 * nothing is out of reach, and a section is never cut (`docs-section.ts`: an upgrade needs all of
 * it). What an opening over the limit has left stands first among them.
 */
function openedPage(match: JsonValue): JsonValue {
  const page = longPage(match);
  if (page === undefined) return match;
  const { topic, parts, sections } = page;
  return {
    ...page.match,
    text: parts[0] ?? '',
    truncated: true,
    sections: [...parts.slice(1).map((_, index) => partTopic(topic, index + 2)), ...sections],
  };
}

const matchesOf = (data: JsonValue | undefined): readonly JsonValue[] => {
  const matches = data !== undefined && isRecord(data) ? data['matches'] : undefined;
  return Array.isArray(matches) ? matches : [];
};

/** `x docs`' answer with every long page opened; anything else goes through as it is. */
const forAgent = (data: JsonValue | undefined): JsonValue =>
  data !== undefined && isRecord(data) && Array.isArray(data['matches'])
    ? { ...data, matches: matchesOf(data).map(openedPage) }
    : (data ?? null);

/**
 * `x docs <query> --limit <n> --json`, run in this process. The args are built, never parsed:
 * a question that starts with `-` is a question, and `parseArgs` would read it as a flag.
 */
export async function searchDocs(
  ctx: { readonly root: string; readonly env: Env; readonly runner: Runner },
  query: string,
  limit: number,
): Promise<unknown> {
  const ask = (positional: string) => {
    const args: ParsedArgs = {
      command: 'docs',
      subcommand: undefined,
      positionals: [positional],
      flags: new Map([['limit', String(limit)]]),
      json: true,
      help: false,
      passthrough: [],
    };
    return docsCommand.run({
      args,
      cwd: ctx.root,
      env: ctx.env,
      runner: ctx.runner,
      bunVersion: Bun.version,
    });
  };
  const [, name, number] = OPENING_PART.exec(query) ?? [];
  if (name !== undefined) {
    const result = await ask(name);
    const page = longPage(matchesOf(result.data)[0] ?? null);
    const text = page?.parts[Number(number) - 1];
    if (page !== undefined && text !== undefined && result.data !== undefined) {
      const match = { ...page.match, topic: partTopic(page.topic, Number(number)), text };
      return {
        ok: true,
        summary: result.summary,
        data: { matches: [match], suggestions: [], query },
        findings: [],
      };
    }
  }
  // A part that is not there goes the way of a stale anchor: a search by its words.
  const result = await ask(query);
  return {
    ok: result.ok,
    summary: result.summary,
    data: forAgent(result.data),
    findings: result.findings ?? [],
  };
}

const toPosix = (path: string): string => path.split('\\').join('/');

/**
 * What to run after editing `file`: the steps `x verify --changed` would select for it alone, and
 * the narrowest commands that run them. A path outside the app, or one no rule speaks for,
 * selects every step — the planner fails open, and so does this answer.
 */
export async function narrowVerify(root: string, file: string): Promise<unknown> {
  const path = toPosix(relative(resolve(root), resolve(root, file)));
  const plan = planChangedSteps([path], await readChangedFacts(root));
  const rule = plan.files[0]?.rule ?? 'unknown';
  const steps = plan.steps.map((step) => step.name);
  const shown = renderFixShellArg(path, '<file>');
  const whole = steps.length === VERIFY_STEP_NAMES.length;
  const verify = whole ? 'x verify --json' : `x verify --only ${steps.join(',')} --json`;
  // Read off the steps, never off the rule's name: the planner gains rules (`page`), and a test
  // suite among the steps is what says the file's tests are worth running first.
  const tests =
    rule === 'test'
      ? [`x test --filter ${shown} --json`]
      : !whole && steps.includes('unit')
        ? ['x test --affected --dirty --json']
        : [];
  return {
    file: path,
    rule,
    steps,
    // Tests first: they are the fastest red, and the verify line re-runs them inside the gate.
    commands: steps.length === 0 ? [] : [...tests, verify],
    whole: 'x verify --changed --dirty --json',
  };
}

/** `requests.statements` against no running `x dev` — the ledger lives in that process alone. */
export function devNotRunning(): NotImplementedError {
  return new NotImplementedError({
    cause:
      'requests.statements without a running x dev is not implemented in this build: the statement ledger lives in that process',
    fix: 'x dev   # then make the request, and call requests.statements again',
  });
}
