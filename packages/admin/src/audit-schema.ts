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
 * every framework table follows. The log appends and reads; only the opt-in retention target deletes.
 *
 * **Four read indexes.** `(entity, entity_id, at desc, id desc)` is the detail page's history card: one
 * row's trail, newest first, a keyset seek with no sort. `(at desc, id desc)` is the audit screen,
 * and `(actor_id, at desc, id desc)` that screen filtered by who acted: without it, somebody who
 * rarely acts would be found by scanning the trail. `(org_id, at desc, id desc)` is it for an
 * operator with an org, whose every page is filtered by it: over the second index a page of a small
 * org read the whole trail to be full. Each is a write cost paid on every audited request.
 *
 * **And three that hold a call together.** `(request_id)` is every entry of one request, the link each
 * entry has on that screen. `(start_id)` answers whether a start has its end, once for each one a page
 * shows; only an end has the column, so the index holds those alone. `(at desc, id desc)` over the
 * starts alone is the screen asked for what never ended: most starts did, so a page of the others is
 * looked for among them, and not in the whole trail.
 *
 * **`diff` is what the admin already redacted.** A sealed column and a `sensitive` field reach it
 * as `[redacted]` (`crud-input.ts`'s `rowDiff`), so no plaintext is ever a value in this table.
 *
 * **Plain here, `concurrently` on a large table.** These are not sent as they stand: the migrate step
 * builds an index of a table past 8 MB beside its writes (`@ultimat3/cli`'s `framework-schema-plan.ts`;
 * `framework-schema-apply.test.ts` does it to this one, as an earlier release left it).
 *
 * The nullable addition leaves legacy rows unclassified. The retention index is opt-in.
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

alter table x_admin_audit add column if not exists actor_class text;

alter table x_admin_audit add column if not exists start_id uuid;

alter table x_admin_audit add column if not exists started boolean;

create index if not exists x_admin_audit_request_idx on x_admin_audit (request_id);

create index if not exists x_admin_audit_start_idx
  on x_admin_audit (start_id) where start_id is not null;

create index if not exists x_admin_audit_started_idx
  on x_admin_audit (at desc, id desc) where started is true;
`;
