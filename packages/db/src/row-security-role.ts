// Single responsibility: is the role this process serves as subject to row security at all.
// Postgres exempts a superuser, a `bypassrls` role, and a table's owner unless the table FORCES it;
// a policy over any of those refuses nothing. Nor may it own an object where migrations work. Read
// off `current_user`'s attributes and the catalog, never a name.

import { singleLine, stringField } from '@ultimat3/core';
import type { DbClient } from './client';
import { psqlCommand } from './dependent-view';
import { DbError } from './errors';
import { LEDGER_TABLE } from './migration-ledger';
import { actsAsSql, PUBLIC_INSERT, SCHEMA_HELD, servedObjectsSql } from './row-security';
import { literal, quoted, raw, sql } from './sql';

export interface RowSecurityRole {
  readonly role: string;
  readonly superuser: boolean;
  readonly bypassRls: boolean;
  /** Tables this role owns with row security enabled and not forced: the owner sees every row. */
  readonly ownedUnforced: number;
}

interface RoleRow {
  readonly role: string;
  readonly superuser: boolean;
  readonly bypass: boolean;
  readonly unforced: number;
}

/** The attributes, read once. `x doctor` lists them; the boot judges them. */
export async function rowSecurityRole(client: DbClient): Promise<RowSecurityRole> {
  const row = await client.one<RoleRow>(sql`
    select r.rolname as role, r.rolsuper as superuser, r.rolbypassrls as bypass,
      (select count(*) from pg_class c
        where c.relowner = r.oid and c.relrowsecurity and not c.relforcerowsecurity)::int as unforced
    from pg_roles r where r.rolname = current_user`);
  return {
    role: row?.role ?? '',
    superuser: row?.superuser === true,
    bypassRls: row?.bypass === true,
    ownedUnforced: Number(row?.unforced ?? 0),
  };
}

/** Why `role` is exempt, or `undefined` when row security binds it. */
export function rowSecurityExemption(role: RowSecurityRole): string | undefined {
  if (role.superuser) return 'is a superuser';
  if (role.bypassRls) return 'has bypassrls';
  if (role.ownedUnforced > 0) {
    return `owns ${String(role.ownedUnforced)} table(s) with row security enabled and not forced`;
  }
  return undefined;
}

/** `X_DB_ROW_SECURITY_BYPASSED` when the serving role would see every tenant's rows. */
export async function assertRowSecurityBinds(client: DbClient): Promise<void> {
  const role = await rowSecurityRole(client);
  const exemption = rowSecurityExemption(role);
  if (exemption === undefined) return;
  throw new DbError({
    code: 'X_DB_ROW_SECURITY_BYPASSED',
    cause: `database.rowSecurity is on and the connected role ${JSON.stringify(role.role)} ${exemption}, which Postgres exempts from every policy`,
    fix: 'psql "$DATABASE_URL" -c \'alter role <role> nosuperuser nobypassrls\'  # and serve as a role that owns no table: the migrator owns them, ROLE=migrate',
    meta: { role: role.role, superuser: role.superuser, bypassRls: role.bypassRls },
  });
}

/** One object, spelled as `drop <kind> <name>` takes it. */
interface OwnedObject {
  readonly kind: string;
  readonly name: string;
  readonly owner: string;
}

/** Past this many, the rest are counted: the next run names them. */
const NAMED_OBJECTS = 20;
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point.
const CONTROL = /[\u0000-\u001f\u007f]/;

/** The psql statement that PRINTS an object, and changes nothing. */
function showing({ kind, name }: OwnedObject): string {
  switch (kind) {
    case 'function':
    case 'procedure':
      return `\\sf ${name}`;
    case 'operator':
      return `select oprcode::regprocedure from pg_operator where oid = ${literal(name).text}::regoperator`;
    case 'type':
      return `\\dT+ ${name}`;
    case 'table':
    case 'foreign table':
    case 'view':
    case 'materialized view':
    case 'sequence':
      return `\\d+ ${name}`;
    case 'schema':
      return `\\dn+ ${name}`;
    case 'cast':
      return '\\dC+';
    default:
      return `select ${literal(`${kind} ${name}`).text} as owned`;
  }
}

/**
 * The refusal of a serving role that owns something where the migrator works, for the migration that
 * found it and for `x doctor`. The line leads with a look at each object, which changes nothing: its
 * comment holds the two repairs whole, because only a person knows which of the two an object needs.
 */
function servingRoleOwnsObjects(
  owned: readonly OwnedObject[],
  migrator: string | null,
  where: string,
  sourceError?: unknown,
): DbError {
  const open = owned.filter(({ kind }) => kind === PUBLIC_INSERT).map(({ name }) => name);
  if (open.length > 0) {
    const revoke = open
      .filter((name) => !CONTROL.test(name))
      .map((name) => `revoke insert on ${name} from public`);
    return new DbError({
      code: 'X_DB_ROW_SECURITY_BYPASSED',
      cause: `${where}every role of the server may insert into ${singleLine(open.join(', '))}, by a grant to PUBLIC: then each of them serves, and what one made where migrations work could not be told from the app's`,
      fix: `${psqlCommand(revoke.join('; '))}   # as the owner of the table; give the roles your app serves as a grant of their own first`,
      meta: { tables: open.length },
      ...(sourceError === undefined ? {} : { sourceError }),
    });
  }
  const shown = owned.slice(0, NAMED_OBJECTS);
  const rest = owned.length - shown.length;
  const more = rest === 0 ? '' : `, and ${String(rest)} more`;
  const owners = [...new Set(owned.map((object) => object.owner))];
  const held = owners.map((owner) => {
    const its = shown.filter((object) => object.owner === owner);
    return `the serving role ${JSON.stringify(owner)} owns ${its.map(({ kind, name }) => singleLine(`${kind} ${name}`)).join(', ')}`;
  });
  // A name holding a control character would break the pasted line: it is in the cause alone.
  const spelled = shown.filter(({ name }) => !CONTROL.test(name));
  const looks = [...new Set(spelled.map(showing))].map(psqlCommand);
  const to = migrator === null || CONTROL.test(migrator) ? '<the migrator>' : quoted(migrator);
  const keep = spelled
    .filter(({ kind }) => kind !== 'cast')
    .map(({ kind, name }) => `alter ${kind} ${name} owner to ${to}`);
  // The one of these that everybody else's things are in.
  const drop = spelled
    .filter(({ kind }) => kind !== 'schema')
    .map(({ kind, name }) => `drop ${kind} ${name}`);
  const repairs = [
    ...(keep.length === 0 ? [] : [`what is yours: ${psqlCommand(keep.join('; '))}`]),
    ...(drop.length === 0 ? [] : [`what nobody knows: ${psqlCommand(drop.join('; '))}`]),
  ];
  return new DbError({
    code: 'X_DB_ROW_SECURITY_BYPASSED',
    cause: `${where}${held.join('; ')}${more}, where migrations work, and a role that serves is to own nothing there`,
    fix: `${looks.length === 0 ? 'psql "$DATABASE_URL"' : looks.join(' && ')}   # shows each. Then, as a superuser, ${[...repairs, 'then: x db migrate'].join('   ')}`,
    meta: { roles: owners, objects: owned.length },
    ...(sourceError === undefined ? {} : { sourceError }),
  });
}

const textOf = (value: unknown): string => (typeof value === 'string' ? value : '');

/** The lockdown's own refusal (`SCHEMA_HELD`), as the error above. `undefined`: any other failure. */
export function servingRoleOwns(id: string, error: unknown): DbError | undefined {
  if (!(error instanceof DbError)) return undefined;
  if (!stringField(error.sourceError, 'message')?.startsWith(SCHEMA_HELD)) return undefined;
  const detail: unknown = JSON.parse(stringField(error.sourceError, 'detail') ?? '{}');
  const { migrator, objects } = detail as { migrator?: unknown; objects?: unknown };
  const owned = (Array.isArray(objects) ? objects : []).map((object: Record<string, unknown>) => ({
    kind: textOf(object['kind']),
    name: textOf(object['name']),
    owner: textOf(object['owner']),
  }));
  if (owned.length === 0) return undefined;
  const where = `migration "${singleLine(id)}": `;
  return servingRoleOwnsObjects(owned, textOf(migrator) || null, where, error.sourceError);
}

/**
 * The schemas the session's path names, as a `name[]`. `current_schemas` leaves out one the role may
 * not use, and it needs no USAGE to create there what the migrator, who may, then finds by name.
 */
const PATH_SCHEMAS = `((select coalesce(array_agg(n.nspname), '{}') from pg_namespace n where exists (
  select from regexp_matches(replace(current_setting('search_path'), '"$user"', quote_ident(current_user)), '"((?:[^"]|"")*)"|([^",[:space:]]+)', 'g') m
  where n.nspname = coalesce(replace(m[1], '""', '"'), lower(m[2]))))::name[])`;

/**
 * The same refusal, asked as the serving role itself: what `x doctor` reports. What a role it may act
 * as owns counts too, unless that is the one that migrates: the migration stops at the same. Before the first migration nobody has said who that is, and one that owns a
 * table under a policy is taken for it. `migrator`, an oid, where the caller knows it: this role may
 * have no right to use the schema the ledger is in.
 */
export async function assertServingRoleOwnsNothing(
  client: DbClient,
  migrator?: string | undefined,
): Promise<void> {
  // Who migrates is who made the ledger.
  const ledger =
    migrator === undefined
      ? `(select l.relowner from pg_class l where l.oid = to_regclass('${LEDGER_TABLE}'))`
      : `${literal(migrator).text}::oid`;
  const migrates = `coalesce(o.owner = ${ledger}, exists (select from pg_class t where t.relrowsecurity and t.relowner = o.owner))`;
  const owned = await client.query<OwnedObject>(
    raw(
      `select o.kind, o.name, o.rolname::text as owner from (${servedObjectsSql(PATH_SCHEMAS, ledger)}) o where o.rolname = current_user or o.kind = '${PUBLIC_INSERT}' or (o.serves and ${actsAsSql('current_user::regrole', 'o.owner')} and not ${migrates}) order by o.rank, o.name`,
    ),
  );
  if (owned.length === 0) return;
  const named = await client.one<{ readonly name: string | null }>(
    raw(
      `select pg_get_userbyid(w.role)::text as name from (select ${ledger}) w(role) where w.role <> current_user::regrole`,
    ),
  );
  throw servingRoleOwnsObjects(owned, named?.name ?? null, 'database.rowSecurity is on and ');
}
