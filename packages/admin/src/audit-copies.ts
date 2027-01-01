// Single responsibility: the copies an audit log hands on (`sinks`), and the one thing its callers need
// to know of one that failed: whether the entry itself was stored. `append` throws either way, for a
// write and its entry are undone together where a log can undo them; an entry by itself is not.

import type { AuditSink } from '@ultimat3/core/adapter';
import type { AuditDraft, AuditEntry } from './audit';

/** The entry that was in the log when a sink threw this, which is thrown on unchanged. */
const stored = new WeakMap<object, AuditEntry>();

/** One after another, `entry` being in the log: the first sink that throws ends it. */
export async function copyEntry(
  sinks: readonly AuditSink<AuditEntry>[],
  entry: AuditEntry,
): Promise<void> {
  for (const sink of sinks) {
    try {
      await sink.write(entry);
    } catch (error) {
      if (typeof error === 'object' && error !== null) stored.set(error, entry);
      throw error;
    }
  }
}

/** What `append(draft)` stored before it threw `error`. A log of an app's own never says. */
export function storedDespite(error: unknown, draft: AuditDraft): AuditEntry | undefined {
  const entry = typeof error === 'object' && error !== null ? stored.get(error) : undefined;
  // A sink may throw one object for every entry: this has to be the one just handed over.
  return entry?.requestId === draft.requestId &&
    entry.startId === draft.startId &&
    entry.started === draft.started &&
    entry.outcome === draft.outcome
    ? entry
    : undefined;
}
