// The entry that says how a call ended, written when nothing of the call can be undone any more. A log
// that cannot take it is the operator's problem and not the caller's: logged as an error, reported,
// counted, and the call answers what it would have.

import { counter, failureFields, logger, reportError } from '@ultimat3/core';
import type { AuditDraft, AuditEntry, AuditLog } from './audit';

/** Logged when the end of a call could not be written: which call's, and why. */
export const AUDIT_END_LOST = 'admin.audit.end_lost';
/** Logged when that end is in the trail and a sink did not take its copy. Nothing is missing there. */
export const AUDIT_COPY_LOST = 'admin.audit.copy_lost';
/** Calls whose end is missing from the trail, by the outcome it would have said. */
export const AUDIT_ENDS_LOST_TOTAL = 'admin_audit_ends_lost_total';

const lost = counter(AUDIT_ENDS_LOST_TOTAL, {
  unit: '{entry}',
  description: 'Calls whose end could not be written to the admin audit trail, by its outcome',
});

/** One append and how it went: what was thrown, if anything, and the entry if it is in the log. */
export type Appended =
  | { readonly entry: AuditEntry; readonly failure?: undefined }
  | { readonly entry: AuditEntry | undefined; readonly failure: { readonly error: unknown } };

/** `audit.append`, told apart: an entry that is not there, and one that is and whose copy failed. */
export async function appended(audit: AuditLog, draft: AuditDraft): Promise<Appended> {
  const held: { entry?: AuditEntry } = {};
  try {
    return {
      entry: await audit.append(draft, (entry) => {
        held.entry = entry;
      }),
    };
  } catch (error) {
    return { entry: held.entry, failure: { error } };
  }
}

/** The entry, or `undefined` where it is not in the log. Never throws. */
export async function appendEnd(
  audit: AuditLog,
  draft: AuditDraft,
): Promise<AuditEntry | undefined> {
  const { entry, failure } = await appended(audit, draft);
  if (failure === undefined) return entry;
  const { requestId, operation, entity, entityId, outcome } = draft;
  if (entry === undefined) lost.add(1, { outcome });
  logger.error(entry === undefined ? AUDIT_END_LOST : AUDIT_COPY_LOST, {
    operation,
    entity,
    entityId,
    outcome,
    requestId,
    ...failureFields(failure.error),
  });
  reportError(failure.error, {
    source: 'http',
    scope: { requestId, operation: `admin.audit ${operation}` },
  });
  return entry;
}
