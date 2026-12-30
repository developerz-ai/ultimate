// The DDL of the admin's framework tables, and nothing else: a LEAF module, so the boot's
// `FRAMEWORK_SCHEMA` (`@ultimat3/cli`) can apply them in every role through `@ultimat3/admin/schema`
// without pulling one screen, one view or one stylesheet into a worker's module graph. The audit
// table is declared here; the error-groups table beside it, in its own leaf, re-exported below.

/** `x_error_groups` — one subpath for every admin table the boot applies, one import line there. */
export { ERROR_GROUPS_TABLE, SQL_ERROR_GROUPS_TABLE } from './error-groups-schema';

/** The table. One name, read by this DDL and by `audit-pg.ts`'s insert and select. */
export const ADMIN_AUDIT_TABLE = 'x_admin_audit';

/**
 * Applied by the boot (`@ultimat3/cli`'s `FRAMEWORK_SCHEMA`), never by an app migration — the rule
 * every framework table follows. A plain table: there is no `appendOnly` entity modifier in this
 * tree, so "append-only" is `audit-pg.ts` issuing an `insert` and a `select` and nothing else.
 *
 * **Four indexes.** `(entity, entity_id, at desc, id desc)` is the detail page's history card: one
 * row's trail, newest first, a keyset seek with no sort. `(at desc, id desc)` is the audit screen,
 * and `(actor_id, at desc, id desc)` that screen filtered by who acted: without it, somebody who
 * rarely acts is found by reading a trail nothing purges. `(org_id, at desc, id desc)` is it for an
 * operator with an org, whose every page is filtered by it: over the second index a page of a small
 * org read the whole trail to be full. Each is a write cost paid on every audited request.
 *
 * **`diff` is what the admin already redacted.** A sealed column and a `sensitive` field reach it
 * as `[redacted]` (`crud-input.ts`'s `rowDiff`), so no plaintext is ever a value in this table.
 *
 * **No retention and no purge**, for `x_audit`'s reason: how long a trail is kept is a legal
 * question with a different answer per app.
 */
export const SQL_ADMIN_AUDIT_TABLE = `
create table if not exists x_admin_audit (
  id          uuid        primary key,
  at          timestamptz not null,
  request_id  text        not null,
  actor_id    text        not null,
  actor_roles jsonb       not null,
  org_id      text,
  operation   text        not null,
  kind        text        not null,
  entity      text        not null,
  entity_id   text,
  permission  text        not null,
  outcome     text        not null,
  reason      text        not null,
  diff        jsonb       not null,
  recorded_at timestamptz not null default now()
);

create index if not exists x_admin_audit_entity_idx
  on x_admin_audit (entity, entity_id, at desc, id desc);

create index if not exists x_admin_audit_at_idx on x_admin_audit (at desc, id desc);

create index if not exists x_admin_audit_actor_idx
  on x_admin_audit (actor_id, at desc, id desc);

create index if not exists x_admin_audit_org_idx
  on x_admin_audit (org_id, at desc, id desc);
`;
