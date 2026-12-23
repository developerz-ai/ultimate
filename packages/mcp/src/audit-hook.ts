// `onAudit`: the gate's decisions, as data, handed on AFTER `audit.ts` has written the log line —
// one audit path with a second destination, never a second path.
//
// Core's `AuditSink` records what an action or query DID (`surface: 'mcp'`); this records what the
// MCP gate decided, mostly before any primitive ran: hidden, scope-denied, invalid-args, a refused
// token. No `AuditRecord` can carry those — there is no `ctx`, often no primitive, and nothing ran.

import type { Clock, Logger } from '@ultimat3/core';
import { addressNetwork, logger, stringField, systemClock } from '@ultimat3/core';
import type { RequestFacts as McpRequestFacts } from '@ultimat3/http';
import type { McpAuditEntry, McpResourceAuditEntry } from './audit';
import { auditResourceRead, auditToolCall, CALLER_LEFT } from './audit';
import type { Thrown } from './failure-report';
import { callerLeft, reportServerFault } from './failure-report';

/** Why the transport refused before a caller existed. The 429 is `throttled` whichever came first. */
/** `origin-refused`: a cross-origin `Origin`, refused 403 before the token is read. */
export type McpAuthRefusal =
  | 'missing-token'
  | 'rejected-token'
  | 'not-an-agent'
  | 'throttled'
  | 'origin-refused';

/** One decision. `at` is the auditor's clock, never `new Date()`; the token never travels. */
export type McpAuditEvent =
  | ({ readonly kind: 'tool-call'; readonly at: Date } & McpAuditEntry)
  | ({ readonly kind: 'resource-read'; readonly at: Date } & McpResourceAuditEntry)
  | {
      readonly kind: 'auth-refused';
      readonly at: Date;
      readonly reason: McpAuthRefusal;
      /** The HTTP status the caller was answered: 401, 403 or 429. */
      readonly status: number;
      readonly facts: McpRequestFacts;
    };

/**
 * Where the app keeps them: a table, a SIEM, a queue. Fire-and-forget by design — see `deliver`.
 * `mcpServer({ onAudit })` and `defineAppMcp({ onAudit })`; the route reads its server's.
 */
export type McpAuditHook = (event: McpAuditEvent) => void | Promise<void>;

/**
 * `thrown` is what a `failed` call threw: its cause goes on the log line and, when it is this
 * server's fault, to the error monitor. Never on the event `onAudit` is handed — a decision, not data.
 */
export interface McpAuditor {
  toolCall(entry: McpAuditEntry, thrown?: Thrown): void;
  resourceRead(entry: McpResourceAuditEntry, thrown?: Thrown): void;
  authRefused(reason: McpAuthRefusal, status: number, facts: McpRequestFacts): void;
}

export interface McpAuditorInput {
  readonly onAudit?: McpAuditHook | undefined;
  /** Stamps `at`. Defaulted, never read inline, so a test can freeze it. */
  readonly clock?: Clock | undefined;
  /** Where the lines go. The process logger unless a test reads them. */
  readonly log?: Logger | undefined;
}

/** A caller's hang-up arrives as an uncoded throw: named, so it reads as one and not as a bug. */
const named = <E extends { readonly code?: string }>(entry: E, thrown: Thrown | undefined): E =>
  thrown !== undefined && callerLeft(thrown.error) ? { ...entry, code: CALLER_LEFT } : entry;

export function mcpAuditor(input: McpAuditorInput = {}): McpAuditor {
  const log = input.log ?? logger;
  const clock = input.clock ?? systemClock;
  const hook = input.onAudit;
  return {
    toolCall(said, thrown) {
      const entry = named(said, thrown);
      auditToolCall(entry, log, thrown);
      if (thrown !== undefined && entry.outcome === 'failed') {
        const { caller, code, tool } = entry;
        reportServerFault(thrown, { method: 'tools/call', caller, code, subject: { tool } });
      }
      if (hook !== undefined) deliver(hook, { kind: 'tool-call', at: clock.now(), ...entry }, log);
    },
    resourceRead(said, thrown) {
      const entry = named(said, thrown);
      auditResourceRead(entry, log, thrown);
      if (thrown !== undefined && entry.outcome === 'failed') {
        const { caller, code, uri: resource } = entry;
        reportServerFault(thrown, {
          method: 'resources/read',
          caller,
          code,
          subject: { resource },
        });
      }
      if (hook !== undefined) {
        deliver(hook, { kind: 'resource-read', at: clock.now(), ...entry }, log);
      }
    },
    authRefused(reason, status, facts) {
      // `warn`, the level of every refusal a prober can drive: a token walk is the same shape as a
      // tool-name walk one step earlier. Except `missing-token`, at `info`: MCP's own OAuth
      // discovery opens unauthenticated, so EVERY legitimate client's first connect lands there.
      // The address is its NETWORK (core's `addressNetwork`, an IPv6 /64 — the failure meter's key),
      // never the full address; the hook's `facts` keep the host's answer. The user agent and origin
      // stay in the event only — caller-controlled text an alert rule has no use for.
      const line = {
        surface: 'mcp',
        reason,
        status,
        path: facts.path,
        ...(facts.address === null ? {} : { address: addressNetwork(facts.address) }),
      };
      // info: the auth audit trail records every refusal; no token is its least severe rung, never a warn.
      if (reason === 'missing-token') log.info(`mcp.auth.${reason}`, line);
      else log.warn(`mcp.auth.${reason}`, line);
      if (hook !== undefined) {
        deliver(hook, { kind: 'auth-refused', at: clock.now(), reason, status, facts }, log);
      }
    },
  };
}

/** The auditor a server built without `onAudit` uses: the log line, and nothing else. */
export const LOG_ONLY_AUDITOR: McpAuditor = mcpAuditor();

/**
 * A hook that throws or rejects changes NO answer. The log line — the record that cannot be turned
 * off — is already written, and a refusal that turned into a 500 when the app's sink was down
 * would be a signal a prober could read. So the failure is reported, once, at `error`, carrying the
 * thrown value's `code` when it has one and never its message: a sink's message names a host.
 * Not awaited, so a slow sink cannot hold a JSON-RPC answer; a hook that must not lose an event
 * queues it itself.
 */
function deliver(hook: McpAuditHook, event: McpAuditEvent, log: Logger): void {
  const failed = (thrown: unknown): void => {
    const code = stringField(thrown, 'code');
    log.error('mcp.audit-hook.failed', {
      surface: 'mcp',
      event: event.kind,
      ...(code === undefined ? {} : { code }),
    });
  };
  try {
    const pending = hook(event);
    if (pending instanceof Promise) pending.catch(failed);
  } catch (thrown) {
    failed(thrown);
  }
}
