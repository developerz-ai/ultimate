// The chain to one search index: every send waits for the one before it, so the index hears this
// process's writes in commit order. A call is given up at a deadline, and what that leaves behind is
// said or repaired here: the call that failed, the removal that arrives late, the stop that cannot wait.

import { beginWork, isUltimateError, logger, onShutdown, renderThrowable } from '@ultimat3/core';
import type { SearchDocument, SearchIndex, SearchScope } from './search-index';

/** The one log event a failed mirror writes — its fields name the entity, the op and the code. */
export const SEARCH_INDEX_WRITE_FAILED = 'entity.search-index.write-failed';

const rebuild = (entity: string): string =>
  `reindex({ name: 'reindex-${entity}', entity, source, tenant: 'none' })`;

export const unmirrored = (entity: string, op: string, cause: string, code?: string): void => {
  logger.warn(SEARCH_INDEX_WRITE_FAILED, {
    entity,
    op,
    ...(code === undefined ? {} : { code }),
    cause,
    fix: `${rebuild(entity)}   # rebuild the index, which missed this ${op}`,
  });
};

export const mirrorFailed = (entity: string, op: string, error: unknown): void =>
  unmirrored(entity, op, renderThrowable(error), isUltimateError(error) ? error.code : undefined);

/** Ids to remove from one scope, at the tombstone's version. */
export interface Removals extends SearchScope {
  readonly op: string;
  readonly version: number;
  readonly ids: readonly string[];
}

/**
 * How long one call may hold the writes behind it: on a half-open socket it is for ever, and every
 * later write of the process waited there with no line in the log. The one given up is logged with
 * the rebuild that repairs it. Should it still arrive, `version` refuses the documents it holds that
 * are old, but for a row deleted since: its document is back until the rebuild, and answers no search,
 * for a hit is read from the table. A removal is another matter (`Late`).
 */
export const SEARCH_INDEX_DEADLINE_MS = 30_000;

/**
 * An id whose removal was given up and may still arrive. It would take with it a row inserted again
 * within the same millisecond, so the document sent since is kept, to be sent again after it.
 */
interface Late {
  removals: number;
  document: SearchDocument | undefined;
}

/** Past this many ids, late removals are left to the rebuild their own line asks for. */
export const MAX_LATE_IDS = 10_000;

interface Chain {
  /** The next send waits for the last, whatever it answered, or did not. */
  tail: Promise<void>;
  /** Rows sent and not answered yet, by entity. */
  readonly waiting: Map<string, number>;
  readonly late: Map<string, Late>;
  /** Takes back the line a stop would write: held only while something waits. */
  unwatch: (() => void) | undefined;
}

const chains = new WeakMap<SearchIndex, Chain>();

const chainOf = (index: SearchIndex): Chain => {
  const held = chains.get(index);
  if (held !== undefined) return held;
  const chain: Chain = {
    tail: Promise.resolve(),
    waiting: new Map(),
    late: new Map(),
    unwatch: undefined,
  };
  chains.set(index, chain);
  return chain;
};

const keyOf = ({ entity, tenant }: SearchScope, id: string): string =>
  JSON.stringify([entity, tenant, id]);

/** After the drain's wait for work in flight, which this is, and before the log exporter closes. */
const sayAtStop = (index: SearchIndex, { waiting }: Chain): (() => void) =>
  onShutdown(
    'entity.search-index',
    () => {
      const entities = [...waiting.keys()];
      const rows = [...waiting.values()].reduce((sum, count) => sum + count, 0);
      const each = [...waiting].map(([entity, count]) => `${String(count)} of ${entity}`);
      logger.warn(SEARCH_INDEX_WRITE_FAILED, {
        entity: entities.join(', '),
        op: 'stop',
        cause: `the process stopped before the '${index.name}' search index answered ${String(rows)} rows: ${each.join(', ')}`,
        fix: `${entities.map(rebuild).join('; ')}   # rebuild the index, which may have missed them`,
      });
    },
    { phase: 'inflight' },
  );

/** Counts `rows` as waiting. Returns what to call once they are answered, or given up. */
const waitFor = (index: SearchIndex, chain: Chain, rows: ReadonlyMap<string, number>) => {
  // Work in flight until it is answered: a drain waits for the committed writes still queued here.
  const finished = beginWork();
  const { waiting } = chain;
  for (const [entity, count] of rows) waiting.set(entity, (waiting.get(entity) ?? 0) + count);
  chain.unwatch ??= sayAtStop(index, chain);
  return () => {
    for (const [entity, count] of rows) {
      const left = (waiting.get(entity) ?? 0) - count;
      if (left > 0) waiting.set(entity, left);
      else waiting.delete(entity);
    }
    if (waiting.size === 0) {
      chain.unwatch?.();
      chain.unwatch = undefined;
    }
    finished();
  };
};

const send = (
  index: SearchIndex,
  op: string,
  rows: ReadonlyMap<string, number>,
  call: () => Promise<void>,
  givenUp?: (answer: Promise<void>) => void,
): void => {
  const chain = chainOf(index);
  const answered = waitFor(index, chain, rows);
  chain.tail = chain.tail.then(async () => {
    const late = Promise.withResolvers<'late'>();
    const timer = setTimeout(() => late.resolve('late'), SEARCH_INDEX_DEADLINE_MS);
    try {
      const answer = call();
      if ((await Promise.race([answer, late.promise])) === 'late') {
        const waited = `did not answer within ${String(SEARCH_INDEX_DEADLINE_MS)} ms`;
        for (const entity of rows.keys()) {
          unmirrored(entity, op, `the '${index.name}' search index ${waited}`);
        }
        givenUp?.(answer);
      }
    } catch (error) {
      for (const entity of rows.keys()) mirrorFailed(entity, op, error);
    } finally {
      clearTimeout(timer);
      answered();
    }
  });
};

export const sendDocuments = (index: SearchIndex, documents: readonly SearchDocument[]): void => {
  const rows = new Map<string, number>();
  for (const { entity } of documents) rows.set(entity, (rows.get(entity) ?? 0) + 1);
  const { late } = chainOf(index);
  send(index, 'index', rows, () => {
    for (const document of late.size === 0 ? [] : documents) {
      const owed = late.get(keyOf(document, document.id));
      if (owed !== undefined) owed.document = document;
    }
    return index.index(documents, { committed: true });
  });
};

export const sendRemovals = (index: SearchIndex, removals: Removals): void => {
  const { entity, tenant, op, version, ids } = removals;
  const { late } = chainOf(index);
  const keys = () => ids.map((id) => keyOf(removals, id));
  // Over, whatever it answered: what it may have taken goes again. To an index it left alone, or that
  // has newer, a document is a replay.
  const settled = () => {
    const taken: SearchDocument[] = [];
    for (const key of keys()) {
      const owed = late.get(key);
      if (owed === undefined) continue;
      if (owed.document !== undefined) taken.push(owed.document);
      owed.removals -= 1;
      if (owed.removals === 0) late.delete(key);
    }
    if (taken.length > 0) sendDocuments(index, taken);
  };
  send(
    index,
    op,
    new Map([[entity, ids.length]]),
    () => {
      for (const key of late.size === 0 ? [] : keys()) {
        const owed = late.get(key);
        if (owed !== undefined) owed.document = undefined;
      }
      return index.remove({ entity, tenant }, ids, version);
    },
    (answer) => {
      if (late.size + ids.length > MAX_LATE_IDS) return;
      for (const key of keys()) {
        const owed = late.get(key) ?? { removals: 0, document: undefined };
        owed.removals += 1;
        late.set(key, owed);
      }
      answer.then(settled, settled);
    },
  );
};
