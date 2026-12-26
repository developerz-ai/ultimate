// Single responsibility: the operator's facts as a queued batch knows them, by NAME. A value of one is
// the app's own, of any shape, and belongs to the request that resolved it; so on the worker a rule
// that reads one is refused, and a batch whose rules read one to be admitted is never queued.

import type { ActorFactMap } from '@ultimat3/core';
import { logger, renderFixLiteral, UltimateError, withheldFacts } from '@ultimat3/core';
import { decideAction } from './action-gate';
import { unnamedFacts } from './actor';
import { whoActed } from './audit-seam';
import { type AdminActor, type AdminAuthz, type AdminDecision, adminDenied } from './authz';
import { type BatchEnqueue, type BatchRow, MAX_BATCH_ROWS } from './batch';
import { rowWhere } from './list-scope';

/** The one log message this writes, once per chunk. A subscriber matches `log.record` against it. */
export const ADMIN_BATCH_FACT_WITHHELD = 'admin.batch.fact_withheld';

/** The reason a row refused for a withheld fact is audited under. */
const FACT_WITHHELD_REASON = 'admin.batch.fact-withheld';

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

/** One chunk's (or one request's) facts by name, and what became of every read of them. */
export class NamedFacts {
  readonly facts: ActorFactMap;
  readonly #action: string;
  readonly #refused: AdminBatchFactError[] = [];
  /** The first fact read while nothing refused yet: the reader got `undefined`, and it is logged. */
  #missed: AdminBatchFactError | undefined;
  #refuses = false;

  constructor(action: string, names: readonly string[]) {
    this.#action = action;
    this.facts = withheldFacts(names, (fact) => this.#read(fact));
  }

  /**
   * From here on a read is refused. Until then it answers `undefined`, what every read on a worker
   * answered before the names were carried: the app's services are built with the context, whether
   * the action uses them or not, and one of them reading a fact is no rule deciding by it.
   */
  refuse(): this {
    this.#refuses = true;
    return this;
  }

  #read(fact: string): undefined {
    const error = new AdminBatchFactError(this.#action, fact);
    if (this.#refuses) {
      this.#refused.push(error);
      throw error;
    }
    this.#missed ??= error;
    return undefined;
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
    if (refusal !== undefined && rows.every((row) => row.outcome === 'refused')) throw refusal;
    const said = refusal ?? this.#missed;
    if (said !== undefined) {
      logger.warn(ADMIN_BATCH_FACT_WITHHELD, {
        action: this.#action,
        batchId: chunk.batchId,
        index: chunk.index,
        refused: this.#refused.length,
        code: said.code,
        cause: said.cause,
        fix: said.fix,
      });
    }
    return rows;
  }
}

/**
 * Asked before the first chunk is queued: a rule that reads a fact to admit the batch, or a `rows`
 * scope that does, would refuse every row on the worker, where the operator is no longer looking. A
 * fact under a symbol is refused unread: no rule there could be told that it was not carried.
 */
export function refuseFactReads(
  chunk: Pick<Parameters<BatchEnqueue>[0], 'action' | 'resource' | 'ctx'>,
  names: readonly string[],
): void {
  const { action, resource, ctx } = chunk;
  const [unnamed] = unnamedFacts(ctx.actor);
  if (unnamed !== undefined) throw new AdminBatchFactError(action.name, unnamed);
  if (names.length === 0) return;
  const named = new NamedFacts(action.name, names).refuse();
  const actor: AdminActor = { ...whoActed(ctx.actor), facts: named.facts };
  try {
    rowWhere(resource, actor);
    decideAction(action, actor, ctx.authz, { entity: resource.name });
  } catch (error) {
    if (named.refusal === undefined) throw error;
  }
  if (named.refusal !== undefined) throw named.refusal;
}
