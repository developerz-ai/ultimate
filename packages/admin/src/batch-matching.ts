// "All matching" as ONE set-based call: an action that declares `matching` is handed the list's own
// `where` and answers `{ affected, remaining }` — the shape of a store's bounded bulk verb. Decided
// by the batch's gate, confirmed as a set, audited as one entry; `batch.ts` routes here.

import type { AdminDecision } from './authz';
import type { CrudCtx } from './crud';
import { auditedFor } from './crud-outcome';
import { type AdminListRequest, listWhere } from './list-scope';
import { ADMIN_DESTROY, CONFIRMATION_REQUIRED_REASON, confirmationToken } from './permissions';
import type { AdminAction, AdminActionCtx, AdminMatchingResult } from './registry';
import type { AdminResource } from './resource';

/** The reason the one entry of a set-based batch carries. */
export const BATCH_MATCHING_REASON = 'admin.batch.matching';
const MATCHING_FAILED_REASON = 'admin.error.action-failed';

/** The token a destructive set-based batch is typed against: the count is the store's to know. */
export const matchingConfirmationToken = (entity: string): string =>
  confirmationToken(entity, 'all matching');

/** What a destructive set still has to be told, before anything else is asked of its input. */
export interface MatchingUnconfirmed {
  readonly token: string;
  readonly decision: AdminDecision;
}

export interface MatchingInput {
  readonly resource: AdminResource;
  readonly action: AdminAction & Required<Pick<AdminAction, 'matching'>>;
  readonly ctx: CrudCtx;
  readonly request: Pick<AdminListRequest, 'scope' | 'filters'>;
  /** Already validated against the action's schema. */
  readonly input: Readonly<Record<string, unknown>>;
  /** The batch's own grant, decided before this is called. */
  readonly decision: AdminDecision;
}

/** Asked before the input is judged: the form it opens is the first its operator sees of the input. */
export function matchingUnconfirmed(
  resource: Pick<AdminResource, 'name'>,
  action: Pick<AdminAction, 'destructive'>,
  confirmation: string | undefined,
): MatchingUnconfirmed | undefined {
  // `expected`, as the gate names it: a typed-to-confirm echo the page prints, not a secret.
  const expected = matchingConfirmationToken(resource.name);
  if (action.destructive !== true || confirmation === expected) return undefined;
  return {
    token: expected,
    decision: {
      allowed: false,
      permission: ADMIN_DESTROY,
      reason: CONFIRMATION_REQUIRED_REASON,
      trace: [`confirmation: expected "${expected}"`],
    },
  };
}

/** The set-based write of a batch that is confirmed. */
export async function runMatching(args: MatchingInput): Promise<AdminMatchingResult> {
  const { resource, action, ctx } = args;
  // The list's own composition, the row scope first: an org-scoped operator's set is that org's.
  const { where } = listWhere(resource, ctx.actor, args.request);
  const actionCtx: AdminActionCtx = {
    requestId: ctx.requestId,
    actorId: ctx.actor.id,
    locale: ctx.actor.locale ?? 'en',
    timeZone: ctx.actor.timeZone ?? 'UTC',
  };
  // The set-based write and its one entry commit together or not at all — a `matching` verb that
  // rides the ambient transaction is rolled back with an entry that could not be written, and the
  // log says `failed`. Or, for an action that saves as it goes, its start and its end.
  const { value } = await auditedFor(action)(
    ctx.audit,
    {
      requestId: ctx.requestId,
      actor: ctx.actor,
      operation: action.name,
      kind: 'action',
      entity: resource.name,
      permission: args.decision.permission,
    },
    { allowed: BATCH_MATCHING_REASON, failed: MATCHING_FAILED_REASON },
    null,
    () => action.matching({ where, input: args.input, ctx: actionCtx }),
    (answered) => ({
      entityId: null,
      diff: [
        { field: 'affected', before: null, after: answered.affected },
        { field: 'remaining', before: null, after: answered.remaining },
      ],
    }),
  );
  return value;
}
