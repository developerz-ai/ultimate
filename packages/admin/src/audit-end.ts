// The entry that says how a call ended, written when nothing of the call can be undone any more. A log
// that cannot take it is the operator's problem and not the caller's: logged as an error, reported,
// counted, and the call answers what it would have.

import { counter, failureFields, logger, reportError } from '@ultimat3/core';
import type { AuditDraft, AuditEntry, AuditLog } from './audit';

/** Logged when the end of a call could not be written: which call's, and why. */
export const AUDIT_END_LOST = 'admin.audit.end_lost';
/** Calls whose end is missing from the trail, by the outcome it would have said. */
export const AUDIT_ENDS_LOST_TOTAL = 'admin_audit_ends_lost_total';

const lost = counter(AUDIT_ENDS_LOST_TOTAL, {
  unit: '{entry}',
  description: 'Calls whose end could not be written to the admin audit trail, by its outcome',
});

/** The entry, or `undefined` where the log refused it. Never throws. */
export async function appendEnd(
  audit: AuditLog,
  draft: AuditDraft,
): Promise<AuditEntry | undefined> {
  try {
    return await audit.append(draft);
  } catch (error) {
    const { requestId, operation, entity, entityId, outcome } = draft;
    lost.add(1, { outcome });
    logger.error(AUDIT_END_LOST, {
      operation,
      entity,
      entityId,
      outcome,
      requestId,
      ...failureFields(error),
    });
    reportError(error, {
      source: 'http',
      scope: { requestId, operation: `admin.audit ${operation}` },
    });
    return undefined;
  }
}
