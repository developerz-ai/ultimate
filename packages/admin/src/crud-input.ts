// What a write is handed, made safe to judge: sealed values split around the entity's schema, the
// tenant column taken out of the caller's hands, and the audit diff of what the write changed.
// Pure over the resource — `crud.ts` decides and writes, this file only shapes the input.

import { REDACTED } from '@ultimat3/core';
import { type AuditFieldDiff, diffRows } from './audit';
import type { CrudCtx } from './crud';
import type { AdminRow } from './registry';
import type { AdminResource } from './resource';
import { maskedInDiff } from './row-projection';

export interface SplitInput {
  /** What the entity's `$schema` judges — it omits sealed columns, so they must not reach it. */
  readonly open: Readonly<Record<string, unknown>>;
  /** Sealed values the caller actually supplied. Empty is "unchanged", never "set to empty". */
  readonly secrets: Readonly<Record<string, unknown>>;
}

/**
 * A sealed column is WRITE-ONLY here: it rides around `$schema` (which has no member for it) and
 * straight into the repo, whose own parse judges the plaintext before sealing it. An absent or
 * empty value is dropped, so an edit form that left the box empty changes nothing.
 */
export function splitSecrets(
  resource: AdminResource,
  input: Readonly<Record<string, unknown>>,
): SplitInput {
  const names = new Set(resource.secretFields.map((field) => field.name));
  const open: Record<string, unknown> = {};
  const secrets: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (!names.has(key)) open[key] = value;
    else if (value !== undefined && value !== null && value !== '') secrets[key] = value;
  }
  return { open, secrets };
}

export interface ClearedSecrets {
  /** `null` for each sealed column to clear: what the entity's own write reads as "no value". */
  readonly cleared: Readonly<Record<string, null>>;
  /** Named, and NOT NULL: there is no "no value" to store. */
  readonly refused: readonly string[];
}

/**
 * The sealed columns a caller asked to CLEAR, by name. Never read off a value: empty and `null` both
 * mean "unchanged" in a secret's place. A new value beside the request wins — the stored one is gone
 * either way — and a name that is no sealed column of the update side is dropped, as any other is.
 */
export function clearedSecrets(
  resource: AdminResource,
  names: readonly string[],
  typed: Readonly<Record<string, unknown>>,
): ClearedSecrets {
  const asked = resource.secretFields.filter(
    (field) =>
      names.includes(field.name) && field.on !== 'create' && !Object.hasOwn(typed, field.name),
  );
  return {
    cleared: Object.fromEntries(
      asked.filter((field) => field.nullable === true).map((field) => [field.name, null]),
    ),
    refused: asked.filter((field) => field.nullable !== true).map((field) => field.name),
  };
}

/**
 * The tenant column is never a caller's to choose. A create is stamped with the ACTING actor's
 * tenant — the handle refuses any other, and refuses a row that names none — and a patch never
 * carries the column at all, so a posted `orgId` cannot move a row between tenants or even ask to.
 */
export function withoutTenant(
  resource: AdminResource,
  input: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const tenant = resource.entity.$tenantColumn ?? null;
  if (tenant === null || !Object.hasOwn(input, tenant)) return input;
  return Object.fromEntries(Object.entries(input).filter(([key]) => key !== tenant));
}

export function withTenant(
  resource: AdminResource,
  ctx: CrudCtx,
  input: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const tenant = resource.entity.$tenantColumn ?? null;
  const open = withoutTenant(resource, input);
  // An actor with no tenant leaves the column unset, and the entity's own schema refuses the row
  // by the column's name — the admin does not invent a tenant for anyone.
  return tenant === null || ctx.actor.orgId === undefined
    ? open
    : { ...open, [tenant]: ctx.actor.orgId };
}

/**
 * Only what this resource lets a caller write, on this side. A `hidden` field is in no field
 * list and a `readOnly` one (a generated column, the tenant, an override) is in the HTML form and
 * the MCP schema for nobody, so a direct `adminCreate`/`adminUpdate` caller is cut the same way —
 * skipping the form is not a way around it. A `sensitive` field stays writable: unreadable is not
 * read-only. A field declared `on: 'create'` is set once and never patched; one declared
 * `on: 'update'` has no value until the row exists.
 */
export function onlyFor(
  resource: AdminResource,
  side: 'create' | 'update',
  input: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const offered = new Set(
    [...resource.fields, ...resource.secretFields]
      .filter((field) => !field.readOnly && (field.on === undefined || field.on === side))
      .map((field) => field.name),
  );
  return Object.fromEntries(Object.entries(input).filter(([key]) => offered.has(key)));
}

/**
 * The audit diff of one write. A sealed column gets one entry per WRITE — that it changed, never
 * what it held — and never an entry read off a row: a repository row hides the property, but a
 * hand-written `repo:` override may not, and the diff must not be where a plaintext leaks. A
 * `sensitive` or `hidden` column, and a property no column declares, changed without saying to what.
 */
export function rowDiff(
  resource: AdminResource,
  before: AdminRow | null,
  after: AdminRow | null,
  secrets: Readonly<Record<string, unknown>> = {},
): readonly AuditFieldDiff[] {
  const sealed = new Set(resource.secretFields.map((field) => field.name));
  return [
    ...diffRows(before, after, { redact: maskedInDiff(resource, [before, after]) }).filter(
      (change) => !sealed.has(change.field),
    ),
    ...Object.keys(secrets).map((field) => ({ field, before: REDACTED, after: REDACTED })),
  ];
}
