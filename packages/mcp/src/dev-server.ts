// The built-in MCP dev server — the reason an agent needs no framework documentation.
//
// Documentation describes; these tools answer. An agent asks `routes.list` instead of
// reading a routing guide, `errors.explain` instead of searching a code, `verify.run`
// instead of guessing whether it is done. Every tool declares a scope, and the two that can
// change something (`db.migrate`, `tests.run`) say so in their own description so a model
// reading only the catalog still knows what it is holding.
//
// Data sources are a single injected `DevHost`. Route and policy description live in
// packages of this same tier, and the shell-side capabilities (db, tests, logs) belong to
// the CLI, so this file defines the interface and the CLI satisfies it.

import { spellFix } from '@ultimat3/core';
import type { DevAgentHost } from './dev-agent-tools';
import { agentHostOf, agentTools } from './dev-agent-tools';
import type { DevGraphHost } from './dev-graph-tool';
import { graphTool } from './dev-graph-tool';
import { describeSchema, ENTITY_ARG } from './dev-schema-describe';
import type { UiInteractInput, UiInteractResult } from './dev-ui-interact';
import { uiInteractTools } from './dev-ui-interact';
import type {
  UiDiffInput,
  UiDiffResult,
  UiInspectInput,
  UiInspectResult,
  UiIslandInput,
  UiIslandResult,
  UiShotInput,
  UiShotResult,
} from './dev-ui-tools';
import { uiTools } from './dev-ui-tools';
import type { QueryLimits, QueryRows } from './query-limits';
import { capQueryRows, DEFAULT_QUERY_ROWS, QUERY_LIMITS, resolveQueryLimits } from './query-limits';
import type { DatabaseTarget } from './readonly-sql';
import { assertBranchDatabase, assertReadOnlyQuery, PARSE_GUARD } from './readonly-sql';
import type { AnyMcpTool, McpToolResult, ToolArgs } from './registry';
import { jsonResult, textResult } from './registry';
import type { JsonSchema } from './wire';
import { NO_ARGS } from './wire';

export type {
  UiInspectSpec,
  UiInteractInput,
  UiInteractInspect,
  UiInteractResult,
  UiInteractStep,
  UiInteractStepKind,
  UiInteractStepResult,
} from './dev-ui-interact';
export { UI_INTERACT_LIMITS, UI_INTERACT_STEP_SCHEMA, uiInteractTools } from './dev-ui-interact';
// Re-exported, not re-declared: `index.ts` and the CLI import the `ui.*` vocabulary from here, and
// the extraction to `dev-ui-tools.ts` was about the ceiling, never about moving the API.
export type {
  UiColorScheme,
  UiDiffInput,
  UiDiffResult,
  UiInspectActive,
  UiInspectBox,
  UiInspectInput,
  UiInspectIslands,
  UiInspectMatch,
  UiInspectResult,
  UiInspectSelector,
  UiIslandInput,
  UiIslandResult,
  UiScopes,
  UiShotInput,
  UiShotResult,
  UiViewportName,
} from './dev-ui-tools';
export {
  STYLE_NAME,
  UI_DIFF_DEFAULT_THRESHOLD,
  UI_INSPECT_LIMITS,
  UI_VIEWPORTS,
  uiTools,
  viewportOf,
} from './dev-ui-tools';

/** Scopes the dev server gates on. A token carries a subset; the rest is invisible. */
export const DEV_SCOPES = {
  read: 'dev:read',
  test: 'dev:test',
  logs: 'dev:logs',
  dbRead: 'db:read',
  dbMigrate: 'db:migrate',
} as const;

export interface TestRun {
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
  readonly durationMs: number;
  readonly failures: readonly { readonly test: string; readonly message: string }[];
}

export interface MigrateResult {
  readonly branch: string;
  readonly applied: readonly string[];
  readonly pending: readonly string[];
}

export interface QueueDepth {
  readonly queue: string;
  readonly pending: number;
  readonly running: number;
  readonly failed: number;
}

export interface ErrorExplanation {
  readonly code: string;
  readonly cause: string;
  readonly fix: string;
  /** The docs-site page of a framework code; an app's own code has none. */
  readonly docs?: string | undefined;
}

export interface VerifyStep {
  readonly name: string;
  readonly ok: boolean;
  readonly detail?: string;
}

export interface VerifyResult {
  readonly ok: boolean;
  readonly steps: readonly VerifyStep[];
}

/** Description sources. Satisfied by `frameworkIntrospection` in a real app. */
export interface DevIntrospection {
  routes(): unknown;
  entities(): unknown;
  actions(): unknown;
  queries(): unknown;
  policies(): unknown;
  jobs(): unknown;
  jobInspect(name: string): unknown;
}

/**
 * Shell-side capabilities. Satisfied by the CLI, which owns the process and the DB — and the app
 * graph (`queryGraph`, from `DevGraphHost`), which is `@ultimat3/manifest`'s, a tier beside this one.
 */
export interface DevCapabilities extends DevGraphHost {
  readonly database: DatabaseTarget;
  // The four agent tools' answers (`dev-agent-tools.ts`), optional so a host written against an
  // earlier 31.x still compiles: a host without one answers that tool X_NOT_IMPLEMENTED.
  readonly searchDocs?: DevAgentHost['searchDocs'];
  readonly explainQuery?: DevAgentHost['explainQuery'];
  readonly requestStatements?: DevAgentHost['requestStatements'];
  readonly narrowVerify?: DevAgentHost['narrowVerify'];
  readonly researchDesign?: DevAgentHost['researchDesign'];
  /**
   * Run one already-parsed read-only statement under layers 1–2 (a SELECT-only role, a
   * `BEGIN READ ONLY` transaction, `limits.timeoutMs`) and return at most `limits.maxRows + 1`
   * rows — the extra row is how the tool tells `truncated` without a second count query.
   */
  runQuery(sql: string, limits: QueryLimits): Promise<QueryRows>;
  runMigrations(branch: string, dryRun: boolean): Promise<MigrateResult>;
  queueDepth(): Promise<readonly QueueDepth[]>;
  runTests(filter: string | undefined): Promise<TestRun>;
  tailLogs(lines: number, role: string | undefined): Promise<readonly string[]>;
  readManifest(): Promise<string>;
  explainError(code: string): ErrorExplanation | undefined;
  /**
   * `x verify`, the same command the shell runs. `only` is its `--only`: the named steps, every
   * other one skipped and the run marked "not a gate run". Absent, the whole gate.
   */
  verify(fix: boolean, only?: readonly string[]): Promise<VerifyResult>;
  /**
   * Photograph one route against the running dev server (or a scratch one), the way `x shot
   * <route>` does, at a viewport and colour scheme the caller names. Refuses a route that declares
   * no JS budget: a picture of a route nobody has finished is a picture of a draft, and the gate
   * refuses the same route as `X_BUDGET_UNMEASURED`.
   */
  shotRoute(input: UiShotInput): Promise<UiShotResult>;
  /** `x shot --island <name> [--state <id>]` as a tool: every declared state, photographed and judged. */
  shotIsland(input: UiIslandInput): Promise<UiIslandResult>;
  /**
   * DOM, computed-style and (optionally) accessibility facts for a set of selectors, read in ONE
   * navigation of the route — the browser is the cost, so one call reads many. Same route gate
   * as `shotRoute`; takes the same PNG and verdict, under an `inspect/` subdirectory.
   */
  inspectRoute(input: UiInspectInput): Promise<UiInspectResult>;
  /**
   * Drive the route through a bounded step list (click, type, press, focus, wait), each step
   * followed by an island settle, then photograph it and optionally read `inspectRoute`'s facts —
   * ONE navigation. Same route gate; the PNG lands under `interact-<hash of the steps>/`.
   */
  interactRoute(input: UiInteractInput): Promise<UiInteractResult>;
  /**
   * Compare two PNGs the `ui.*` tools wrote — both paths relative to the app root and confined to
   * `.x/shot/`, which is what lets a tool that reads files sit under `dev:read`. No browser: the
   * pixels are decoded, counted and written back by `@ultimat3/core`'s raw-pixel seam.
   */
  diffShots(input: UiDiffInput): Promise<UiDiffResult>;
}

export type DevHost = DevIntrospection & DevCapabilities;

const NAME_ARG: JsonSchema = {
  type: 'object',
  properties: { name: { type: 'string', description: 'Job name from jobs.inspect with no name.' } },
  additionalProperties: false,
};

/** Every dev tool, in one array so `x mcp serve` and the HTTP transport share the catalog. */
export function devTools(host: DevHost): readonly AnyMcpTool[] {
  return [
    read(
      'routes.list',
      'Route table as `x routes --json` prints it: pages, then every action, query and runtime.ts route.',
      NO_ARGS,
      () => jsonResult(host.routes()),
    ),

    read(
      'schema.describe',
      'Entities with columns, types and invariants. `entity` narrows to one, by name or table.',
      ENTITY_ARG,
      (args) => describeSchema(host.entities(), args['entity']),
    ),

    read(
      'policies.list',
      'Every policy: permission, subject, and where it is enforced.',
      NO_ARGS,
      () => jsonResult(host.policies()),
    ),

    read(
      'actions.describe',
      'Every action and query: input/output schema, policy, cache tags, MCP exposure.',
      NO_ARGS,
      () => jsonResult({ actions: host.actions(), queries: host.queries() }),
    ),

    read(
      'jobs.inspect',
      'Job definitions, retry policy and steps. Omit name for all jobs.',
      NAME_ARG,
      (args) => {
        const name = args['name'];
        return jsonResult(typeof name === 'string' ? host.jobInspect(name) : host.jobs());
      },
    ),

    read('queue.depth', 'Pending, running and failed counts per queue.', NO_ARGS, async () =>
      jsonResult(await host.queueDepth()),
    ),

    read('manifest.read', 'The generated x.manifest.json as text.', NO_ARGS, async () =>
      textResult(await host.readManifest()),
    ),

    // What an edit reaches, before it is made: `x impact` / `x graph --from --to` as a tool.
    graphTool(host, DEV_SCOPES.read),

    // `docs.search`, `db.explain`, `requests.statements`, `verify.narrow`, and `ui.research` under
    // `dev:test` (it drives a browser) — `dev-agent-tools.ts`.
    ...agentTools(agentHostOf(host), {
      read: DEV_SCOPES.read,
      logs: DEV_SCOPES.logs,
      dbRead: DEV_SCOPES.dbRead,
      test: DEV_SCOPES.test,
    }),

    read(
      'errors.explain',
      'Explain a stable X_* error code: cause, exact fix command, docs link.',
      {
        type: 'object',
        properties: { code: { type: 'string', description: 'e.g. X_DB_DRIFT' } },
        required: ['code'],
        additionalProperties: false,
      },
      (args) => {
        const code = String(args['code']);
        const explanation = host.explainError(code);
        return explanation === undefined
          ? textResult(`unknown error code: ${code}`, true)
          : jsonResult({ ...explanation, fix: spellFix(explanation.fix) });
      },
    ),

    // ── gated: reads real data ────────────────────────────────────────────────
    {
      name: 'db.query',
      description:
        'Run ONE read-only SQL statement. Writes, multiple statements, locking clauses ' +
        'and data-modifying CTEs are refused (X_MCP_QUERY_REJECTED), not merely discouraged. ' +
        `Runs as a SELECT-only role in a READ ONLY transaction, capped at ${QUERY_LIMITS.maxRows} ` +
        `rows, ${QUERY_LIMITS.maxBytes} bytes and ${QUERY_LIMITS.timeoutMs}ms; the answer's ` +
        '`guards` names the defences that engaged and `truncatedBy` names any cap that bit.',
      scope: DEV_SCOPES.dbRead,
      destructive: false,
      inputSchema: {
        type: 'object',
        properties: {
          sql: { type: 'string', description: 'One SELECT/WITH/EXPLAIN/SHOW statement.' },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: QUERY_LIMITS.maxRows,
            default: DEFAULT_QUERY_ROWS,
          },
        },
        required: ['sql'],
        additionalProperties: false,
      },
      async handle(args: ToolArgs) {
        // Layer 3, here, before the host ever sees the string; layers 1–2 in the host; layer 4
        // on the way out. The caps run in this handler rather than in the host because a host
        // that forgets them is a host that answers a million rows into a model's context.
        const statement = assertReadOnlyQuery(String(args['sql']));
        const limits = resolveQueryLimits(args['limit']);
        const rows = await host.runQuery(statement, limits);
        return jsonResult(capQueryRows({ ...rows, guards: [PARSE_GUARD, ...rows.guards] }, limits));
      },
    },

    // ── gated: changes state ──────────────────────────────────────────────────
    {
      name: 'db.migrate',
      description:
        'Apply pending migrations to the current BRANCH database. Refuses a production or ' +
        'non-branch target (X_MCP_NOT_BRANCH_DB). Use ROLE=migrate to deploy.',
      scope: DEV_SCOPES.dbMigrate,
      destructive: true,
      inputSchema: {
        type: 'object',
        properties: {
          dryRun: { type: 'boolean', default: false, description: 'Plan only, apply nothing.' },
        },
        additionalProperties: false,
      },
      async handle(args: ToolArgs) {
        const branch = assertBranchDatabase(host.database);
        const dryRun = args['dryRun'] === true;
        return jsonResult(await host.runMigrations(branch, dryRun));
      },
    },
    {
      name: 'tests.run',
      description:
        'Run x test (executes project code): the same files, runner and environment as the shell. ' +
        'Optional substring filter on the test path.',
      scope: DEV_SCOPES.test,
      destructive: true,
      inputSchema: {
        type: 'object',
        properties: { filter: { type: 'string', description: 'Substring match on test path.' } },
        additionalProperties: false,
      },
      async handle(args: ToolArgs) {
        const filter = typeof args['filter'] === 'string' ? args['filter'] : undefined;
        const run = await host.runTests(filter);
        return { ...jsonResult(run), ...(run.failed > 0 ? { isError: true } : {}) };
      },
    },
    {
      name: 'verify.run',
      description:
        'Run x verify: types, lint, boundaries, migrations, manifest drift, tests, budgets. ' +
        'This is the shippable contract. `fix: true` applies safe autofixes; `only` runs the ' +
        'named steps (x verify --only), which is not a gate run.',
      scope: DEV_SCOPES.test,
      destructive: true,
      inputSchema: {
        type: 'object',
        properties: {
          fix: { type: 'boolean', default: false },
          only: { type: 'array', items: { type: 'string' }, minItems: 1 },
        },
        additionalProperties: false,
      },
      async handle(args: ToolArgs) {
        const only = Array.isArray(args['only'])
          ? args['only'].filter((step): step is string => typeof step === 'string')
          : undefined;
        const result = await host.verify(args['fix'] === true, only);
        return { ...jsonResult(result), ...(result.ok ? {} : { isError: true }) };
      },
    },
    // The five `ui.*` tools live in `dev-ui-tools.ts` and `dev-ui-interact.ts` (ceiling); same
    // catalog. Four launch a browser under `dev:test`; `ui.diff` reads two files they already
    // wrote, under `dev:read`.
    ...uiTools(host, { test: DEV_SCOPES.test, read: DEV_SCOPES.read }),
    ...uiInteractTools(host, DEV_SCOPES.test),
    {
      name: 'logs.tail',
      description: 'Last N log lines, optionally for one runtime role (web/sync/worker/...).',
      scope: DEV_SCOPES.logs,
      destructive: false,
      inputSchema: {
        type: 'object',
        properties: {
          lines: { type: 'integer', minimum: 1, maximum: 2000, default: 100 },
          role: {
            type: 'string',
            enum: ['web', 'sync', 'worker', 'scheduler', 'migrate', 'replicator'],
          },
        },
        additionalProperties: false,
      },
      async handle(args: ToolArgs) {
        const lines = typeof args['lines'] === 'number' ? args['lines'] : 100;
        const role = typeof args['role'] === 'string' ? args['role'] : undefined;
        return textResult((await host.tailLogs(lines, role)).join('\n'));
      },
    },
  ];
}

/** Shorthand for the introspection tools: `dev:read`, non-destructive, no role filter. */
function read(
  name: string,
  description: string,
  inputSchema: JsonSchema,
  handle: (args: ToolArgs) => Promise<McpToolResult> | McpToolResult,
): AnyMcpTool {
  return {
    name,
    description,
    inputSchema,
    scope: DEV_SCOPES.read,
    destructive: false,
    async handle(args: ToolArgs) {
      return await handle(args);
    },
  };
}
