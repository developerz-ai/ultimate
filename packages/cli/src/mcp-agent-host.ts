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

/**
 * A long page as its opening and the topic of every section, each of which this tool answers WHOLE:
 * nothing is out of reach, and a section is never cut (`docs-section.ts`: an upgrade needs all of it).
 */
function openedPage(match: JsonValue): JsonValue {
  if (!isRecord(match)) return match;
  const { topic, text } = match;
  if (typeof topic !== 'string' || typeof text !== 'string') return match;
  if (text.length <= WIKI_PAGE_LIMIT || !WHOLE_PAGE.test(topic)) return match;
  const sections = wikiHeadings(text).filter(({ level }) => level === 2 || level === 3);
  const opening = text.split('\n').slice(0, sections[0]?.line).join('\n').trimEnd();
  // One character over the limit, so a line that ends exactly on it is kept whole.
  const cut = opening.length > WIKI_PAGE_LIMIT ? opening.lastIndexOf('\n', WIKI_PAGE_LIMIT) : -1;
  return {
    ...match,
    text: cut > 0 ? opening.slice(0, cut) : opening.slice(0, WIKI_PAGE_LIMIT),
    truncated: true,
    sections: sections.map(({ anchor }) => `${topic}#${anchor}`),
  };
}

/** `x docs`' answer with every long page opened; anything else goes through as it is. */
function forAgent(data: JsonValue | undefined): JsonValue {
  if (data === undefined || !isRecord(data)) return data ?? null;
  const { matches } = data;
  return Array.isArray(matches) ? { ...data, matches: matches.map(openedPage) } : data;
}

/**
 * `x docs <query> --limit <n> --json`, run in this process. The args are built, never parsed:
 * a question that starts with `-` is a question, and `parseArgs` would read it as a flag.
 */
export async function searchDocs(
  ctx: { readonly root: string; readonly env: Env; readonly runner: Runner },
  query: string,
  limit: number,
): Promise<unknown> {
  const args: ParsedArgs = {
    command: 'docs',
    subcommand: undefined,
    positionals: [query],
    flags: new Map([['limit', String(limit)]]),
    json: true,
    help: false,
    passthrough: [],
  };
  const result = await docsCommand.run({
    args,
    cwd: ctx.root,
    env: ctx.env,
    runner: ctx.runner,
    bunVersion: Bun.version,
  });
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
