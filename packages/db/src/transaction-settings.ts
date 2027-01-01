// Single responsibility: the settings every root transaction begins with — the seam row security
// rides. `@ultimat3/entity` registers the provider (it alone knows the actor's tenant and whether a
// `crossTenant()` scope is open); `withTransaction` asks it once per BEGIN. Same shape as core's
// `currentWriteOrigin`: a value read at the moment of use, never threaded through a parameter.

import { logger, tryUseContext } from '@ultimat3/core';
import type { DbClient } from './client';
import type { LocalSettings } from './local-settings';
import { CROSS_TENANT_SETTING, TENANT_SETTING } from './row-security';
import { tenantChanged } from './transaction-errors';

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

/**
 * Asked at each BEGIN, of what it is about to send, and at each nested scope, of what a BEGIN there
 * would. No default: `undefined` is an answer of the provider's, and a second one may differ from it.
 */
export function scopeTenant(settings: LocalSettings | undefined): ScopeTenant {
  if (transactionSettingsInstalled()) {
    const every = settings?.[CROSS_TENANT_SETTING] === 'on';
    return { armed: true, tenant: every ? EVERY_TENANT : settings?.[TENANT_SETTING] };
  }
  const org = tryUseContext()?.actor.orgId;
  return { armed: false, tenant: org === undefined || org === null ? undefined : String(org) };
}

/**
 * Places already told, kept with the pool they were told of: another pool in the same process is
 * another database. They are places in code, so there are only so many.
 */
const told = new WeakMap<DbClient, Set<string>>();

/** A frame of the runtime's, or of the framework's as an app has it installed. */
const NOT_THE_APPS = /\((?:node|bun):|\/node_modules\/@ultimat3\//;

/**
 * Who called `opener`, innermost first: `app/run-as.ts:12:3 < app/orgs.ts:41:9`. Three frames, as the
 * engine drops the one of a call that is only returned: a helper's line would stand for all its callers.
 */
function placeUnder(opener: (...args: never[]) => unknown): string {
  const holder: { stack?: string } = {};
  Error.captureStackTrace(holder, opener);
  const frames = (holder.stack ?? '').split('\n').filter((line) => !NOT_THE_APPS.test(line));
  const places = frames.flatMap((line) => /([^\s(]+:\d+:\d+)\)?$/.exec(line)?.[1] ?? []);
  const home = `${process.cwd()}/`;
  return places.length === 0
    ? 'unknown'
    : places
        .slice(0, 3)
        .map((place) => place.replace(home, ''))
        .join(' < ');
}

/**
 * Say of a nested scope that it is opened for another tenant than its root's BEGIN named, once for
 * each place that opens one. A scope that names no tenant asks for nobody's rows, and runs in the
 * one around it. An error with row security on, where such a scope does not do what it says; without
 * it nothing is wrong yet. It runs either way: 34.0.0 throws what is logged here.
 *
 * Postgres is never told the new tenant instead. The setting is the connection's, so a statement of
 * the outer scope that runs beside this one would be judged by it, and read another tenant's rows.
 */
export function sayTenantChange(
  root: ScopeTenant,
  pool: DbClient,
  opener: (...args: never[]) => unknown,
): void {
  const own = scopeTenant(transactionSettings());
  if (own.tenant === undefined || own.tenant === root.tenant) return;
  const at = placeUnder(opener);
  const places = told.get(pool) ?? new Set<string>();
  if (places.has(at)) return;
  told.set(pool, places.add(at));
  const outer =
    root.tenant === undefined
      ? 'no tenant'
      : root.tenant === EVERY_TENANT
        ? EVERY_TENANT
        : 'one tenant';
  const one = outer === 'one tenant' ? 'another tenant' : 'one tenant';
  const inner = own.tenant === EVERY_TENANT ? EVERY_TENANT : one;
  const { code, cause, fix } = tenantChanged(outer, inner);
  logger[own.armed ? 'error' : 'warn']('db.transaction.tenant_changed', {
    code,
    outer,
    inner,
    at,
    cause,
    fix,
  });
}
