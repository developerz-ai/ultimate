// Single responsibility: the SQL of the database's own tenant guard — enable and FORCE row level
// security on a tenant table, one policy reading the transaction-local `x.tenant` / `x.cross`, its
// renewal, the drop, and who may create beside those tables. Pure text: the generator emits it, the
// drift repair pastes it, the live test runs it.

import { identifierUnsafe } from './errors';
import { APP_ROLE } from './row-security-roles';
import { identifier } from './sql';

/** The one policy name, the same on every table: a policy name is unique per table. */
export const ROW_SECURITY_POLICY = 'ultimate_tenant';
/** The settings `setLocal` writes and the policy reads. Never set at session level. */
export const TENANT_SETTING = 'x.tenant';
export const CROSS_TENANT_SETTING = 'x.cross';

/**
 * A Postgres type name as an entity column records it (`uuid`, `text`, `bigint`, `integer`). A
 * closed shape, re-derived rather than spliced: `create policy` takes no parameter, so a type
 * reaching it is text, and anything but a plain (optionally spaced) word is refused upstream.
 */
const TYPE = /^[a-z][a-z0-9 ]*$/;

/**
 * Unset is `''` (a `set_config` local value reads back as `''` once its transaction ends) and
 * `nullif` turns it into NULL, so an unset tenant matches NO row: fail closed, never open. An unset
 * cross switch reads NULL on a connection that never set it, and `''` on a pooled one whose earlier
 * transaction set it locally; neither is `'on'`, so in both the `else` — the tenant — decides.
 *
 * A `case`, never `tenant or cross`, and the two read the same rows. The difference is the PLAN:
 * the planner multiplies an `or` of two guessed selectivities (~5% together) into every row
 * estimate, so a tenant's 2,500-row keyset page read as ~140 rows and was answered by a bitmap scan
 * and a sort instead of the ordered index scan its `(org_id, …)` index exists for. A `case` is
 * estimated at one half, which keeps that scan (`row-security-plan-shape.test.ts`).
 *
 * Each setting is a scalar subquery, which Postgres runs once per statement (an InitPlan). Bare,
 * `current_setting` was called again for every row judged, and so was the cast: about five times
 * the work on a statement over a few thousand rows. So a statement has ONE tenant, the one set when
 * it judges its first row, and a change made while it runs reaches the next statement only. That
 * cuts both ways: a tenant set half way in lets nothing in, and a cursor opened under `x.cross`
 * reads on across tenants after the switch is off (`row-security-escape.live.test.ts`).
 */
export function tenantRule(column: string, type: string): string {
  if (!TYPE.test(type)) throw identifierUnsafe(type);
  return (
    `(case when (select current_setting('${CROSS_TENANT_SETTING}', true)) = 'on' then true` +
    ` else ${identifier(column).text} = (select nullif(current_setting('${TENANT_SETTING}', true), '')::${type}) end)`
  );
}

/** What the policy may see and what it may write, the same rule: `create` and `alter` alike. */
export const tenantRuleClauses = (rule: string): string => `using ${rule} with check ${rule}`;

const policyOn = (table: string): string =>
  `policy ${identifier(ROW_SECURITY_POLICY).text} on ${identifier(table).text}`;

/** The policy under a rule already rendered: today's (`tenantRule`), or the text a release wrote. */
export const createTenantPolicySql = (table: string, rule: string): string =>
  `create ${policyOn(table)} ${tenantRuleClauses(rule)};`;

/** `if exists`: a database where the policy was already dropped by hand must not fail. */
export const dropTenantPolicySql = (table: string): string =>
  `drop policy if exists ${identifier(ROW_SECURITY_POLICY).text} on ${identifier(table).text};`;

/**
 * `enable` + `force` (an owner is exempt unless forced) + the policy, `using` for what a statement
 * may see and `with check` for what it may write: an insert naming another tenant is refused.
 */
export function enableRowSecuritySql(
  table: string,
  column: string,
  type: string,
): readonly string[] {
  const name = identifier(table).text;
  return [
    `alter table ${name} enable row level security;`,
    `alter table ${name} force row level security;`,
    createTenantPolicySql(table, tenantRule(column, type)),
  ];
}

/**
 * Today's text on a table that already has the policy: replaced whole in one statement, so there is
 * no moment without a policy, and safe to send twice. A statement whose tenant does not change while
 * it runs, which is every statement the framework sends, sees the same rows under either text.
 */
export const renewRowSecuritySql = (table: string, column: string, type: string): string =>
  `alter ${policyOn(table)} ${tenantRuleClauses(tenantRule(column, type))};`;

/** The revert of `enableRowSecuritySql`. */
export function dropRowSecuritySql(table: string): readonly string[] {
  const name = identifier(table).text;
  return [
    dropTenantPolicySql(table),
    `alter table ${name} no force row level security;`,
    `alter table ${name} disable row level security;`,
  ];
}

/** The label of the block below: what says, in a migration's text, that it is this one. */
export const SCHEMA_LOCKDOWN = 'ultimate_schema';
/** How the block's refusal opens: what tells it from any other `raise` (`servingRoleOwns`). */
export const SCHEMA_HELD = 'database.rowSecurity: a serving role owns';

/**
 * What each role owns in `homes` (a `name[]`), a superuser's and a `bypassrls` role's left out: any
 * kind of object `pg_shdepend` records an owner for, and the casts on them, which have none. An
 * extension's members are the extension's, and a column's sequence is its table's. `rank` is the
 * order they can be dropped in. `kind` and `name` are as `drop <kind> <name>` spells them. And each of
 * the schemas itself, whose owner may create there whatever is revoked: `pg_shdepend` records no role
 * that Postgres made, and `pg_database_owner` is one.
 */
export const ownedObjectsSql = (homes: string): string => `with owned as (
    select d.classid, d.objid, d.refobjid as owner, n.oid as inside,
      case o.type when 'statistics object' then 'statistics' else o.type end as kind, o.identity as name
    from pg_shdepend d
    join pg_database b on b.oid = d.dbid and b.datname = current_database()
    join pg_roles r on r.oid = d.refobjid and not r.rolsuper and not r.rolbypassrls
    cross join lateral pg_identify_object(d.classid, d.objid, d.objsubid) o
    join pg_namespace n on quote_ident(n.nspname) = o.schema and n.nspname = any (${homes})
    where d.refclassid = 'pg_authid'::regclass and d.deptype = 'o' and not exists (
      select from pg_depend i where i.classid = d.classid and i.objid = d.objid
      and (i.deptype = 'e' or (o.type = 'sequence' and i.deptype in ('a', 'i'))))
    union all select 'pg_namespace'::regclass, n.oid, n.nspowner, n.oid, 'schema', quote_ident(n.nspname)
      from pg_namespace n join pg_roles r on r.oid = n.nspowner and not r.rolsuper and not r.rolbypassrls
      where n.nspname = any (${homes}))
  select e.owner, e.inside, e.kind, e.name, coalesce(array_position(array['view', 'materialized view',
    'cast', 'operator class', 'operator family', 'operator', 'aggregate', 'function', 'procedure',
    'statistics', 'foreign table', 'table', 'sequence'], e.kind), 99) as rank from (
    select w.owner, w.inside, w.kind, w.name from owned w
    union select h.owner, h.inside, 'cast', (pg_identify_object('pg_cast'::regclass, c.oid, 0)).identity
      from pg_cast c join owned h on (h.classid = 'pg_proc'::regclass and h.objid = c.castfunc)
        or (h.classid = 'pg_type'::regclass and h.objid in (c.castsource, c.casttarget))) e`;

/**
 * Whether the role `one` may act as `other`, each an oid: with its rights, or after a `set role`, to it or
 * to a role that has them. In a role only to hand it on, which is what Postgres 16 gives whoever creates
 * one, is neither. Before 16, which the framework asks for (`wiki/Installation.md`), there is no `SET` to
 * ask about, and every member may `set role`.
 */
export const actsAsSql = (one: string, other: string): string =>
  `exists (select from pg_roles acting where pg_has_role(acting.oid, ${other}, 'USAGE') and (pg_has_role(${one}, acting.oid, 'USAGE')
      or pg_has_role(${one}, acting.oid, case when current_setting('server_version_num')::integer < 160000 then 'MEMBER' else 'SET' end)))`;

/** Of a `pg_class` row `c`: a table under a policy, or one of the framework's own. */
const POLICED = `c.relkind in ('r', 'p') and (c.relrowsecurity or left(c.relname, 2) = 'x_')`;
/** Each grant `a` on it and on a column of it. */
const GRANTS = `(select c.relacl as acl
          union all select t.attacl from pg_attribute t where t.attrelid = c.oid and not t.attisdropped) l, aclexplode(l.acl) a`;

/**
 * Whether `role` (an alias of `pg_roles`) is one the app serves with: `x_app`, or a role that may
 * INSERT, by a grant to it or to a role it may act as, into a table of `homes` that is under a policy or
 * the framework's own, some of its columns alone included (`partitionLockdownSql` asks the same), or
 * into each one `migrator` (an oid) will make: before the first of them there
 * is only its default grant to go by.
 */
const servesSql = (role: string, homes: string, migrator: string): string =>
  `(${role}.rolname = '${APP_ROLE}' or exists (select from pg_class c cross join lateral ${GRANTS}
        where c.relnamespace in (select n.oid from pg_namespace n where n.nspname = any (${homes})) and ${POLICED}
        and a.privilege_type = 'INSERT' and a.grantee <> 0 and a.grantee <> c.relowner
        and ${actsAsSql(`${role}.oid`, 'a.grantee')})
      or exists (select from pg_default_acl d, aclexplode(d.defaclacl) a
        where d.defaclobjtype = 'r' and d.defaclrole = ${migrator}
        and (d.defaclnamespace = 0 or d.defaclnamespace in (select n.oid from pg_namespace n where n.nspname = any (${homes})))
        and a.privilege_type = 'INSERT' and a.grantee <> 0 and a.grantee <> d.defaclrole
        and ${actsAsSql(`${role}.oid`, 'a.grantee')}))`;

/** Those roles, by oid: none that is exempt from every policy, nor the one that migrates. */
export const servingSql = (homes: string, migrator: string): string =>
  `select login.oid from pg_roles login
      where login.oid is distinct from ${migrator} and not login.rolsuper and not login.rolbypassrls
      and ${servesSql('login', homes, migrator)}`;

/** Its kind in the list below: no object, and it stops a migration like one. */
export const PUBLIC_INSERT = 'the right of PUBLIC to insert into';

/**
 * What stands in the way of a migration: each object of `ownedObjectsSql`, its owner's name, and
 * `serves`, whether a role the app serves with is that owner or may act as it. What a login itself
 * may insert into and what it may do as a group are one question: a function of the group is its to
 * change. The one answer for the migration that stops there and for the doctor, which asks as another role.
 * And each table a role that inserts into it would serve by, while PUBLIC may: every role does then,
 * and nothing here says which of them is the app's.
 */
export const servedObjectsSql = (homes: string, migrator: string): string =>
  `with serving as materialized (${servingSql(homes, migrator)})
    select w.*, r.rolname, exists (select from serving s where ${actsAsSql('s.oid', 'w.owner')}) as serves
      from (${ownedObjectsSql(homes)}) w join pg_roles r on r.oid = w.owner
    union all select c.relowner, c.relnamespace, '${PUBLIC_INSERT}', format('%I.%I', n.nspname, c.relname), 0, 'public', true
      from pg_class c join pg_namespace n on n.oid = c.relnamespace and n.nspname = any (${homes})
      where ${POLICED} and exists (select from ${GRANTS} where a.privilege_type = 'INSERT' and a.grantee = 0)`;

/**
 * CREATE on each schema of the migrator's path, taken from PUBLIC and from `x_app`. A migration names
 * its functions and operators by name alone, so whoever may add objects beside them has a say in what
 * the migrator runs. Every role holds it on a server upgraded from Postgres 14.
 *
 * Only the schema's owner, or a member of it, can take a right away. Any other migrator goes on and
 * leaves a WARNING with the lines to run, which `x doctor` prints too: a client drops a notice. A
 * role that was given the right by name keeps it. A migrator that had its own through PUBLIC alone
 * gets it by name. Its path is narrowed first, for `partitionLockdownSql`'s reason.
 *
 * Before that, and whoever may create there, it looks at what is in those schemas already. A serving
 * role is to own nothing in them (`servedObjectsSql`). What one does own ends the migration here,
 * before its first change (`servingRoleOwns` is what the operator reads). What another role made there
 * through PUBLIC is only named, in a WARNING.
 *
 * On its own it looks before anybody else sees the revoke, so `migrate()` commits it once ahead of the
 * migration and waits for the transactions that were open (`schema-closed.ts`); this look is then the last.
 */
export const SCHEMA_LOCKDOWN_SQL = `do $schema$
<<"${SCHEMA_LOCKDOWN}">>
declare
  path text := pg_catalog.current_setting('search_path');
  homes name[] := pg_catalog.current_schemas(false);
  pinned text := pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
  home name;
  holder oid;
  takers text;
  held jsonb;
  others text;
begin
  select jsonb_agg(jsonb_build_object('kind', o.kind, 'name', o.name, 'owner', o.rolname)
      order by o.rank, o.name) filter (where o.serves),
    string_agg(format('%s %s (%I)', o.kind, o.name, o.rolname), ', ' order by o.rank, o.name)
      filter (where not o.serves and o.through_public)
    into held, others from (select w.*,
      exists (select from pg_namespace n, aclexplode(n.nspacl) a where n.oid = w.inside
        and a.privilege_type = 'CREATE' and a.grantee = 0
        and not pg_has_role(w.owner, n.nspowner, 'MEMBER')) as through_public
      from (${servedObjectsSql('homes', 'current_user::regrole')}) w
      where w.rolname <> current_user) o;
  if held is not null then
    raise exception '${SCHEMA_HELD} % in the schemas this migration works in',
      (select string_agg(format('%s %s', e ->> 'kind', e ->> 'name'), ', ') from jsonb_array_elements(held) e)
      using detail = jsonb_build_object('migrator', current_user, 'objects', held)::text,
      hint = 'Look at each one. Give it to the role that migrates, or drop it, and run the migration again.';
  end if;
  if others is not null then
    raise warning 'database.rowSecurity: made through PUBLIC''s right to create, and not by a role of this app: %', others
      using hint = 'Look at the ones you do not know. The migration goes on.';
  end if;
  foreach home in array homes loop
    select n.nspowner into holder from pg_namespace n where n.nspname = home;
    for pass in 1..2 loop
      select string_agg(distinct case when a.grantee = 0 then 'public' else '${APP_ROLE}' end, ', ')
        into takers from pg_namespace n cross join lateral aclexplode(n.nspacl) a
        left join pg_roles r on r.oid = a.grantee
        where n.nspname = home and a.privilege_type = 'CREATE' and a.grantee <> n.nspowner
        and (a.grantee = 0 or r.rolname = '${APP_ROLE}');
      exit when takers is null or pass = 2 or not pg_has_role(holder, 'USAGE');
      begin
        execute format('revoke create on schema %I from %s', home, takers);
        if not has_schema_privilege(home::text, 'CREATE') then
          execute format('grant create on schema %I to %I', home, current_user);
        end if;
      exception when insufficient_privilege or dependent_objects_still_exist then
        null;
      end;
    end loop;
    if takers is not null then
      raise warning 'database.rowSecurity: % may create in schema %, and % could not take that away: what is put there can run with its rights', takers, home, current_user
        using hint = format('as %I, the owner of the schema: grant create on schema %I to %I; revoke create on schema %I from %s;', pg_get_userbyid(holder), home, current_user, home, takers);
    end if;
  end loop;
  perform set_config('search_path', path, true);
end $schema$;`;
