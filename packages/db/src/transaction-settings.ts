// Single responsibility: the settings every root transaction begins with — the seam row security
// rides. `@ultimat3/entity` registers the provider (it alone knows the actor's tenant and whether a
// `crossTenant()` scope is open); `withTransaction` asks it once per BEGIN. Same shape as core's
// `currentWriteOrigin`: a value read at the moment of use, never threaded through a parameter.

import { logger, tryUseContext } from '@ultimat3/core';
import type { LocalSettings } from './local-settings';
import { CROSS_TENANT_SETTING, TENANT_SETTING } from './row-security';
import { TENANT_CHANGED_FIX, tenantChanged } from './transaction-errors';

type SettingsProvider = () => LocalSettings | undefined;

let provider: SettingsProvider | undefined;

/**
 * Install the provider, or `undefined` to remove it. One provider, not a list: two writers of the
 * same setting is a disagreement nobody could see. Unset — every app without row security — costs
 * each BEGIN one comparison and no statement.
 */
export function setTransactionSettings(next: SettingsProvider | undefined): void {
  provider = next;
}

/** What the transaction opening now must set first, or `undefined` for nothing. */
export function transactionSettings(): LocalSettings | undefined {
  return provider?.();
}

/**
 * Whether a provider is installed at all, whatever it answers now. `copy-in.ts` asks: Postgres
 * refuses `COPY FROM` on a table under row-level security (`0A000`) with or without a tenant in
 * scope, so the question is "is row security armed", never "is there a tenant right now".
 */
export function transactionSettingsInstalled(): boolean {
  return provider !== undefined;
}

/**
 * Whose rows a scope is opened for, kept by its root. `armed`: read from what row security is told.
 * Without it there is the actor's own org, which is what it would be told.
 */
export interface ScopeTenant {
  readonly armed: boolean;
  /** `undefined`: the scope names no tenant. */
  readonly tenant: string | undefined;
}

/** Every tenant, as `crossTenant()` opens it. No org id holds a space. */
const EVERY_TENANT = 'every tenant';

/** Asked at each BEGIN and each nested scope. `settings` is what a BEGIN is about to send. */
export function scopeTenant(settings = transactionSettings()): ScopeTenant {
  if (transactionSettingsInstalled()) {
    const every = settings?.[CROSS_TENANT_SETTING] === 'on';
    return { armed: true, tenant: every ? EVERY_TENANT : settings?.[TENANT_SETTING] };
  }
  const org = tryUseContext()?.actor.orgId;
  return { armed: false, tenant: org === undefined || org === null ? undefined : String(org) };
}

let said = false;

/**
 * Refuse a nested scope opened for another tenant than its root's BEGIN named. That BEGIN is the one
 * time row security is told, so in the nested scope an insert is refused by the server and an update
 * matches no row, which reads as done. A scope that names no tenant asks for nobody's rows, and runs
 * in the one around it. Without row security nothing is wrong yet: said once, and refused from the
 * next major on.
 */
export function refuseTenantChange(root: ScopeTenant): void {
  const own = scopeTenant();
  if (own.tenant === undefined || own.tenant === root.tenant) return;
  if (own.armed && root.armed) throw tenantChanged(root.tenant !== undefined);
  if (said) return;
  said = true;
  logger.warn('db.transaction.tenant_changed', {
    code: 'X_DB_TENANT_CHANGED',
    cause:
      'a transaction was opened for one tenant inside one opened for another, or for none: with row security on it is refused, and 34.0.0 refuses it without',
    fix: TENANT_CHANGED_FIX,
  });
}

/** Test seam: it is said again. */
export const resetTenantNotices = (): void => {
  said = false;
};
