// One transaction's search-index ops, merged per `(entity, tenant, id)`: a key's last document, and
// its removal unless a later op wrote it back — sent once the transaction COMMITS, removals first
// (`search-mirror-send.ts`).

import type { SearchDocument, SearchIndex } from './search-index';
import { type Removals, sendDocuments, sendRemovals, unmirrored } from './search-mirror-send';
import type { CommitScope } from './write-commit';

/** One key's op: its document, or its removal at a tombstone version. */
export type MirrorOp = { readonly op: string; readonly document: SearchDocument } | Removal;

interface Removal {
  readonly op: string;
  readonly entity: string;
  readonly tenant: string | null;
  readonly id: string;
  readonly version: number;
}

/**
 * What one key owes at commit. A removal followed by a document keeps BOTH, in that order: the
 * document (`committed`) replaces the tombstone, and the removal is what retires the document the
 * index held — of an older incarnation, at a version the new row may not pass. A document followed
 * by a removal is the removal alone.
 */
interface KeyOps {
  removal?: Removal;
  document?: SearchDocument;
}

interface Pending {
  readonly index: SearchIndex;
  readonly ops: Map<string, KeyOps>;
  readonly unnamed: { readonly entity: string; readonly op: string; readonly count: number }[];
}

const flush = ({ index, ops, unnamed }: Pending): void => {
  const documents: SearchDocument[] = [];
  const removals = new Map<string, Removals & { ids: string[] }>();
  for (const { removal, document } of ops.values()) {
    if (document !== undefined) documents.push(document);
    if (removal === undefined) continue;
    const at = JSON.stringify([removal.entity, removal.tenant, removal.version]);
    const group = removals.get(at) ?? { ...removal, ids: [] };
    group.ids.push(removal.id);
    removals.set(at, group);
  }
  for (const group of removals.values()) sendRemovals(index, group);
  if (documents.length > 0) sendDocuments(index, documents);
  for (const { entity, op, count } of unnamed) {
    unmirrored(entity, op, `${count} rows changed by a store that did not name them`);
  }
};

/** The open batch per transaction: one per scope, flushed by its commit and dropped by rollback. */
const open = new WeakMap<CommitScope, Pending>();

export interface MirrorBatch {
  put(key: string, op: MirrorOp): void;
  unnamed(entity: string, op: string, count: number): void;
}

/**
 * The batch `index` takes this write's ops into: the transaction's, registered on its commit the
 * first time — or, outside one, a batch sent as soon as it is filled (`done`).
 */
export const mirrorBatch = (
  index: SearchIndex,
  scope: CommitScope | undefined,
): MirrorBatch & { done(): void } => {
  const existing = scope === undefined ? undefined : open.get(scope);
  const pending = existing ?? { index, ops: new Map<string, KeyOps>(), unnamed: [] };
  if (scope !== undefined && existing === undefined) {
    open.set(scope, pending);
    scope.onCommit?.(() => {
      open.delete(scope);
      flush(pending);
    });
  }
  return {
    put: (key, op) => {
      if (!('document' in op)) {
        pending.ops.set(key, { removal: op });
        return;
      }
      pending.ops.set(key, { ...pending.ops.get(key), document: op.document });
    },
    unnamed: (entity, op, count) => {
      pending.unnamed.push({ entity, op, count });
    },
    done: () => {
      if (scope === undefined) flush(pending);
    },
  };
};
