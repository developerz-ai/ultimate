// Single responsibility: the operator as a queued batch knows them, onto the queue and back, their
// facts by NAME. A value of one is the app's own, of any shape, and belongs to the request that
// resolved it; so on the worker a rule that reads one is refused, and a batch whose rules read one to
// be admitted is never queued.

import type { ActorFactMap, ActorKind, ActorOrigin } from '@ultimat3/core';
import { factNames, logger, renderFixLiteral, UltimateError, withheldFacts } from '@ultimat3/core';
import { decideAction } from './action-gate';
import { asActor, coreActorOf, unnamedFacts } from './actor';
import { type AdminActor, type AdminAuthz, type AdminDecision, adminDenied } from './authz';
import { type BatchEnqueue, type BatchRow, MAX_BATCH_ROWS } from './batch';
import { rowWhere } from './list-scope';

/** The one log message this writes, once per chunk. A subscriber matches `log.record` against it. */
export const ADMIN_BATCH_FACT_WITHHELD = 'admin.batch.fact_withheld';

/** The reason a row refused for a withheld fact is audited under. */
const FACT_WITHHELD_REASON = 'admin.batch.fact-withheld';

/** Who can queue a chunk: anonymous never reaches the batch gate. */
export const QUEUED_KINDS = ['user', 'service', 'agent'] as const satisfies readonly ActorKind[];
type QueuedKind = (typeof QUEUED_KINDS)[number];

/** The operator as a chunk carries them. */
export interface QueuedOperator {
  readonly id: string;
  readonly kind?: QueuedKind | undefined;
  readonly roles: readonly string[];
  readonly scopes?: readonly string[] | undefined;
  readonly onBehalfOf?: ActorOrigin | undefined;
  /** Direct grants: an operator who holds the permission with no role runs the batch too. */
  readonly permissions?: readonly string[] | undefined;
  readonly orgId?: string | undefined;
  readonly locale?: string | undefined;
  readonly timeZone?: string | undefined;
  /** The facts the operator had, by name: a value of one is never queued. */
  readonly factNames?: readonly string[] | undefined;
}

/** The kind a chunk carries; anonymous cannot have queued one, so it carries none. */
const queuedKind = (kind: ActorKind | undefined): QueuedKind | undefined =>
  kind === 'anonymous' ? undefined : kind;

/** `actor` as a chunk names them: every declared field, and of the facts their names alone. */
export function queuedOperator(actor: AdminActor): QueuedOperator {
  const kind = queuedKind(actor.kind);
  const { onBehalfOf: origin } = actor;
  const names = factNames(actor);
  return {
    id: actor.id,
    ...(kind === undefined ? {} : { kind }),
    roles: [...(actor.roles ?? [])],
    ...(actor.scopes === undefined ? {} : { scopes: [...actor.scopes] }),
    ...(origin === undefined
      ? {}
      : { onBehalfOf: { actorId: origin.actorId, actorKind: origin.actorKind } }),
    ...(actor.permissions === undefined ? {} : { permissions: [...actor.permissions] }),
    ...(actor.orgId === undefined ? {} : { orgId: actor.orgId }),
    ...(actor.locale === undefined ? {} : { locale: actor.locale }),
    ...(actor.timeZone === undefined ? {} : { timeZone: actor.timeZone }),
    ...(names.length === 0 ? {} : { factNames: names }),
  };
}

class AdminBatchFactError extends UltimateError {
  constructor(action: string, fact: string | symbol) {
    const held =
      typeof fact === 'string'
        ? `it reads the operator's fact "${fact}": a queued chunk holds the name of a fact and no value`
        : `the operator has a fact under ${String(fact)}: a queued chunk holds the names of facts, and a symbol is none`;
    super({
      code: 'X_ADMIN_DENIED',
      cause: `the batch "${action}" is over its threshold, so it runs from the queue, and ${held}, so its rows would be decided without it`,
      fix: `batch: true   # on the action ${renderFixLiteral(action, '<action>')} in defineAdmin's actions: it runs in the request, up to ${String(MAX_BATCH_ROWS)} rows at a time — or raise its batch.threshold, or select fewer rows`,
    });
  }
}

/** One chunk's (or one request's) operator, their facts by name, and every read of one refused. */
export class NamedFacts {
  readonly operator: AdminActor;
  readonly #action: string;
  readonly #refused: AdminBatchFactError[] = [];

  constructor(action: string, queued: QueuedOperator) {
    this.#action = action;
    const { id, kind, roles, scopes, onBehalfOf, permissions, orgId, locale, timeZone } = queued;
    const names = queued.factNames ?? [];
    const facts: ActorFactMap = withheldFacts(names, (fact) => this.#read(fact));
    this.operator = {
      id,
      ...(kind === undefined ? {} : { kind }),
      roles,
      ...(scopes === undefined ? {} : { scopes }),
      ...(onBehalfOf === undefined ? {} : { onBehalfOf }),
      ...(permissions === undefined ? {} : { permissions }),
      ...(orgId === undefined ? {} : { orgId }),
      ...(locale === undefined ? {} : { locale }),
      ...(timeZone === undefined ? {} : { timeZone }),
      ...(names.length === 0 ? {} : { facts }),
    };
  }

  #read(fact: string): never {
    const error = new AdminBatchFactError(this.#action, fact);
    this.#refused.push(error);
    throw error;
  }

  /**
   * Run `run` as the operator, the ambient actor too. The app's services are built with that context,
   * whether the action uses them or not: one that reads a fact as it is built, its throw caught or not,
   * would answer every row with what it made up, so nothing runs.
   */
  run<T>(requestId: string, run: () => T): T {
    return asActor(coreActorOf(this.operator), requestId, () => {
      if (this.refusal !== undefined) throw this.refusal;
      return run();
    });
  }

  /** The first read that was refused, if any. */
  get refusal(): UltimateError | undefined {
    return this.#refused[0];
  }

  /**
   * A decision that read one is a denial, audited and counted like the policy's own. It is the READ
   * that is asked about, not the throw: a rule may catch that and answer anyway.
   */
  gate(authz: AdminAuthz): AdminAuthz {
    return {
      decide: (query) => {
        const before = this.#refused.length;
        const denial = (): AdminDecision | undefined => {
          const read = this.#refused[before];
          if (read === undefined) return undefined;
          const trace = [read.cause, `fix: ${read.fix}`];
          return adminDenied(query.permission, FACT_WITHHELD_REASON, trace);
        };
        try {
          const decision = authz.decide(query);
          return denial() ?? decision;
        } catch (error) {
          const denied = denial();
          if (denied === undefined) throw error;
          return denied;
        }
      },
    };
  }

  /**
   * A chunk's rows, once run. One no handler ran in fails its job with the refusal, where the code
   * and the fix are read; any other completes and is logged, because a failed job may be retried by
   * hand, and a retry runs every row again.
   */
  settle(
    rows: readonly BatchRow[],
    chunk: { readonly batchId: string; readonly index: number },
  ): readonly BatchRow[] {
    const { refusal } = this;
    if (refusal === undefined) return rows;
    if (rows.every((row) => row.outcome === 'refused')) throw refusal;
    logger.warn(ADMIN_BATCH_FACT_WITHHELD, {
      action: this.#action,
      batchId: chunk.batchId,
      index: chunk.index,
      refused: this.#refused.length,
      code: refusal.code,
      cause: refusal.cause,
      fix: refusal.fix,
    });
    return rows;
  }
}

/**
 * Asked before the first chunk is queued, as the worker will ask: of the operator the chunk names, and
 * with them as the ambient actor. A rule that reads a fact to admit the batch, a `rows` scope or a
 * service that does, would refuse every row there, where the operator is no longer looking. A fact
 * under a symbol is refused unread: no rule there could be told that it was not carried.
 */
export function refuseFactReads(
  chunk: Pick<Parameters<BatchEnqueue>[0], 'action' | 'resource' | 'ctx'>,
  queued: QueuedOperator,
): void {
  const { action, resource, ctx } = chunk;
  const [unnamed] = unnamedFacts(ctx.actor);
  if (unnamed !== undefined) throw new AdminBatchFactError(action.name, unnamed);
  if (queued.factNames === undefined) return;
  const named = new NamedFacts(action.name, queued);
  try {
    named.run(ctx.requestId, () => {
      rowWhere(resource, named.operator);
      decideAction(action, named.operator, ctx.authz, { entity: resource.name });
    });
  } catch (error) {
    if (named.refusal === undefined) throw error;
  }
  if (named.refusal !== undefined) throw named.refusal;
}
