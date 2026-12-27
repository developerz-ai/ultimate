// Single responsibility: `x doctor`'s row-security questions, asked without booting — with
// `database.rowSecurity` on, is the serving role one Postgres applies policies to (the boot's own
// `X_DB_ROW_SECURITY_BYPASSED`), and what may it make or own where migrations work; with it off,
// does raw `sql` reach a tenant table the policy would guard.

// why: Bun exposes no path-join primitive; Bun.file takes one already joined.
import { join } from 'node:path';
import {
  APP_CONFIG_FILE,
  endOfLiteral,
  errorDocsUrl,
  maskLiterals,
  resolveRole,
  singleLine,
  stripComments,
} from '@ultimat3/core';
import {
  actsAsSql,
  assertRowSecurityBinds,
  assertServingRoleOwnsNothing,
  type DbClient,
  DbError,
  LEDGER_TABLE,
  postgresClient,
  raw,
  setLocal,
  sql,
  statementTables,
  withTransaction,
} from '@ultimat3/db';
import { describeTenancy } from '@ultimat3/entity';
import { loadAppConfig } from './app-config-load';
import { loadApp } from './app-load';
import type { Finding } from './output';
import { findingFrom } from './output';
import { rowSecurityDeclared } from './row-security-boot';
import { quoteArg } from './shell-quote';
import { eachSourceFile } from './source-files';

/**
 * External databases only: an embedded one serves as `x_app` by construction (`serveAsAppRole`).
 * An unreachable server is `database()`'s finding to make, so only the exemption is reported here.
 * The flag-against-migrations half is `X_DB_ROW_SECURITY_DRIFT`, reported by the drift probe.
 */
export async function rowSecurityProbe(
  root: string,
  url: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): Promise<readonly Finding[]> {
  if (url === undefined || url.trim() === '') return [];
  if (!rowSecurityDeclared(await loadAppConfig(root))) return [];
  const client = postgresClient({
    url,
    role: resolveRole({ env }),
    env,
    applicationName: 'x-doctor',
  });
  try {
    await assertRowSecurityBinds(client);
    return [];
  } catch (error) {
    return error instanceof DbError && error.code === 'X_DB_ROW_SECURITY_BYPASSED'
      ? [findingFrom(error)]
      : [];
  } finally {
    await client.close();
  }
}

export const ROW_SECURITY_OFF = 'X_DB_ROW_SECURITY_OFF';

/** One raw `sql\`…\`` statement in the app's source naming a tenant table. */
export interface RawTenantSql {
  readonly at: string;
  readonly table: string;
}

/** The other question: with `database.rowSecurity` OFF, does raw SQL reach a tenant table? */
export interface RowSecurityOffFact {
  readonly declared: boolean;
  readonly touches: readonly RawTenantSql[];
  /** The flag is ON: what the serving role may make, or owns, where migrations work. */
  readonly openings?: readonly Finding[] | undefined;
}

/** A schema of its own path or of the migrator's that the serving role may create in. */
interface SchemaOpening {
  readonly schema: string;
  /** As SQL spells it, and so is `holders`. */
  readonly spelled: string;
  readonly role: string;
  /** The schema's owner: the one role the revoke works for. */
  readonly owner: string;
  readonly grants: readonly CreateGrant[];
  readonly parties: readonly Party[];
}

/** A role that gave or got one of those grants, or the migrator, and whose rights it has. */
interface Party {
  readonly name: string;
  readonly superuser: boolean;
  /** The rights of the schema's owner, which no revoke takes. */
  readonly owns: boolean;
  /** Of the others, itself among them, those whose rights it has. */
  readonly has: readonly string[];
}

/** One grant of CREATE on a schema, each role as SQL spells it. `null` is the owner, who keeps it. */
interface CreateGrant {
  readonly by: string | null;
  readonly to: string | null;
  /** With the right to hand it on. */
  readonly onward: boolean;
  /**
   * To PUBLIC, or to a role this one may act as: what the line takes back. Not to the migrator, nor
   * to the schema's owner, who would give it to itself again: that is said of what the role owns.
   */
  readonly serves: boolean;
}

/** The role `x db migrate` runs as, and the path it is configured with, as `search_path` takes one. */
interface Migrator {
  readonly oid: string;
  /** As SQL spells it. */
  readonly spelled: string;
  /** The schema its ledger is in: the first of its path when it ran, however that was set. */
  readonly home: string;
  readonly path: string | null;
  /** Who is in it, of this role and the roles it is in; `null` where the two are apart. */
  readonly members: string | null;
}

/** Whether the connected role may act as `other`, an oid. */
const actsAs = (other: string) => raw(actsAsSql('current_user::regrole', other));

/**
 * Known by what nobody else makes: the ledger's owner. A table under a policy may be another tool's.
 * The one on this role's path, else the only one there is; `undefined` where neither says who it is.
 * With no path set, a ledger in a schema of the role's own name says the default: `"$user", public`.
 * Its configured path is read as Postgres picks it, the narrowest setting first.
 */
async function migratorOf(client: DbClient): Promise<Migrator | undefined> {
  const rows = await client.query<Migrator & { readonly seen: boolean }>(sql`
    select r.oid::text as oid, quote_ident(r.rolname) as spelled, quote_ident(n.nspname) as home,
      c.oid = to_regclass(${LEDGER_TABLE}) as seen,
      coalesce((select replace(substr(e, strpos(e, '=') + 1), '"$user"', quote_ident(r.rolname))
        from pg_db_role_setting s, unnest(s.setconfig) e where e like 'search_path=%'
        and s.setrole in (r.oid, 0) and s.setdatabase in (0, (select oid from pg_database where datname = current_database()))
        order by s.setrole = 0, s.setdatabase = 0 limit 1),
        case when n.nspname = r.rolname then 'public' end) as path,
      (select string_agg(quote_ident(pg_get_userbyid(m.member)), ', ') from pg_auth_members m
        where m.roleid = r.oid and ${actsAs('r.oid')} and ${actsAs('m.member')}
        and ${raw(actsAsSql('m.member', 'r.oid'))}) as members
    from pg_class c join pg_namespace n on n.oid = c.relnamespace join pg_roles r on r.oid = c.relowner
    where c.relname = ${LEDGER_TABLE} and c.relkind = 'r' and r.rolname <> current_user`);
  return rows.find((row) => row.seen) ?? (rows.length === 1 ? rows[0] : undefined);
}

/**
 * Both questions, over this role's path and the migrator's behind it, set for one transaction: what
 * the migration works in and the role does not name itself. `current_schemas` leaves out a schema the
 * asking role may not use, and CREATE needs no USAGE: the migrator's path is read by the migrator's
 * right to use it, or what this role makes there would be looked up with nobody told.
 */
async function openingsIn(client: DbClient): Promise<readonly Finding[]> {
  const migrator = await migratorOf(client);
  if (migrator !== undefined) {
    const own = await client.one<{ readonly path: string }>(
      sql`select current_setting('search_path') as path`,
    );
    const path = [own?.path, migrator.path, migrator.home].filter((each) => (each ?? '') !== '');
    await setLocal(client, { search_path: path.join(', ') });
  }
  const used = [migrator?.path, migrator?.home].filter((each) => (each ?? '') !== '').join(', ');
  const rows = await client.query<SchemaOpening>(sql`
    select n.nspname::text as schema, quote_ident(n.nspname) as spelled, current_user::text as role,
      pg_get_userbyid(n.nspowner)::text as owner,
      (select coalesce(jsonb_agg(g order by g.by nulls first, g.to), '[]') from (
        select case when a.grantor <> n.nspowner then quote_ident(pg_get_userbyid(a.grantor)) end as by,
          case when a.grantee = 0 then 'public' when a.grantee <> n.nspowner then quote_ident(pg_get_userbyid(a.grantee)) end as to,
          a.is_grantable as onward,
          a.grantee <> n.nspowner and case when a.grantee = 0 then true else ${actsAs('a.grantee')}
            and a.grantee is distinct from ${migrator?.oid ?? null}::oid end as serves
        from aclexplode(n.nspacl) a where a.privilege_type = 'CREATE') g) as grants,
      (with party as (select r.oid, r.rolsuper, quote_ident(r.rolname) as name from pg_roles r
          where r.oid <> n.nspowner and (r.oid = ${migrator?.oid ?? null}::oid or r.oid in (
            select unnest(array[a.grantor, a.grantee]) from aclexplode(n.nspacl) a)))
        select coalesce(jsonb_agg(jsonb_build_object('name', p.name, 'superuser', p.rolsuper,
          'owns', pg_has_role(p.oid, n.nspowner, 'USAGE'),
          'has', (select jsonb_agg(o.name) from party o where pg_has_role(p.oid, o.oid, 'USAGE')))), '[]')
        from party p) as parties
    from pg_namespace n where (n.nspname = any (current_schemas(false))
      or has_schema_privilege(${migrator?.oid ?? null}::oid, n.oid, 'USAGE') and exists (
        select 1 from regexp_matches(${used}::text, '"((?:[^"]|"")*)"|([^",[:space:]]+)', 'g') m
        where n.nspname = coalesce(replace(m[1], '""', '"'), lower(m[2])))) order by 1`);
  // What the role has from the migrator is not a grant to take back: the two are to be apart.
  const findings = rows
    .filter((row) => row.grants.some(({ serves }) => serves))
    .map((row) => openingFinding(row, migrator?.spelled ?? null));
  if (migrator !== undefined && migrator.members !== null) {
    findings.unshift(memberFinding(migrator.spelled, migrator.members));
  }
  try {
    await assertServingRoleOwnsNothing(client, migrator?.oid);
  } catch (error) {
    if (!(error instanceof DbError) || error.code !== 'X_DB_ROW_SECURITY_BYPASSED') throw error;
    findings.push(findingFrom(error));
  }
  return findings;
}

/**
 * What the migration says of the schema (`SCHEMA_LOCKDOWN_SQL`), asked again as the serving role: a
 * client drops a WARNING, and no migration looks again once one has. Nothing of a role that is
 * exempt: `rowSecurityProbe` names that.
 */
async function schemaOpenings(
  url: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): Promise<readonly Finding[]> {
  if (url === undefined || url.trim() === '') return [];
  const role = resolveRole({ env });
  const client = postgresClient({ url, role, env, applicationName: 'x-doctor' });
  try {
    await assertRowSecurityBinds(client);
    return await withTransaction(openingsIn, { client });
  } catch (error) {
    // Exempt, or the server did not answer: another probe's finding, both times.
    if (error instanceof DbError) return [];
    throw error;
  } finally {
    await client.close();
  }
}

/** A login that is in the role that migrates has all it owns, whatever each schema grants. */
const memberFinding = (migrator: string, members: string): Finding => ({
  code: 'X_DB_ROW_SECURITY_BYPASSED',
  cause: `database.rowSecurity is on and the serving role is a member of ${singleLine(migrator)}, the role that migrates and owns the tables, through ${singleLine(members)}: a role that serves is to own nothing`,
  fix: `psql "$DATABASE_URL" -c ${quoteArg(`revoke ${migrator} from ${members}`)}   # DATABASE_URL as a superuser; what the serving role needs of it is a grant of its own first`,
  docs: errorDocsUrl('X_DB_ROW_SECURITY_BYPASSED'),
  at: APP_CONFIG_FILE,
});

/** Made for the line of a grantor that is a superuser, and gone at the end of it. */
const HELPER = 'x_doctor_revoke';

/**
 * The statements after which nobody serves by CREATE on a schema, and who else loses it by them. A
 * revoke takes the grants of the role it runs as and of nobody else, so one that came from another
 * role is taken as that one: by a role that is only in it where it is a superuser, who revokes as the
 * owner, and with an option lent for as long where it has none of its own any more. What goes with a
 * grant is worked out as Postgres does: whoever still has the right to hand it on, by a role it is in
 * too, keeps all it handed on, and else that goes too, from each in turn.
 */
function closing({ spelled, grants, parties }: SchemaOpening, migrator: string | null) {
  const left = new Set(grants);
  const revoke = (from: string, cascades: boolean): string =>
    `revoke create on schema ${spelled} from ${from}${cascades ? ' cascade' : ''}`;
  const may = (role: string, onward: boolean): boolean => {
    const party = parties.find(({ name }) => name === role);
    return (
      party?.owns === true ||
      [...left].some((g) => (g.onward || !onward) && g.to !== null && party?.has.includes(g.to))
    );
  };
  /** Whether others went with it: Postgres then asks for the word `cascade`. */
  const drop = (grant: CreateGrant): boolean => {
    if (!left.delete(grant) || !grant.onward || grant.to === null || may(grant.to, true))
      return false;
    const passed = [...left].filter(({ by }) => by === grant.to);
    for (const each of passed) drop(each);
    return passed.length > 0;
  };
  // Its own right first: a migrator may have had it through PUBLIC alone.
  const statements = migrator === null ? [] : [`grant create on schema ${spelled} to ${migrator}`];
  if (migrator !== null) left.add({ by: null, to: migrator, onward: false, serves: false });
  const grantors: string[] = [];
  for (;;) {
    const by = [...left].find(({ serves }) => serves)?.by;
    if (by === undefined) break;
    const direct = [...left].filter(({ to }) => to === by);
    const lent =
      by === null || direct.some(({ onward }) => onward)
        ? undefined
        : { by: null, to: by, onward: true, serves: false };
    if (lent !== undefined) left.add(lent);
    const theirs = [...left].filter((grant) => grant.serves && grant.by === by);
    const cascades = theirs.filter(drop).length > 0;
    const taken = revoke(theirs.map(({ to }) => to).join(', '), cascades);
    if (by === null) {
      statements.push(taken);
      continue;
    }
    grantors.push(by);
    if (lent !== undefined) {
      statements.push(`grant create on schema ${spelled} to ${by} with grant option`);
    }
    statements.push(
      ...(parties.find(({ name }) => name === by)?.superuser === true
        ? [
            `create role ${HELPER}`,
            `grant ${by} to ${HELPER}`,
            `set role ${HELPER}`,
            taken,
            'reset role',
            `drop role ${HELPER}`,
          ]
        : [`set role ${by}`, taken, 'reset role']),
    );
    if (lent === undefined) continue;
    drop(lent);
    // What it had from the owner without the option stays.
    const back = revoke(by, true);
    statements.push(
      direct.some((grant) => grant.by === null)
        ? back.replace('revoke ', 'revoke grant option for ')
        : back,
    );
  }
  const losing = grants.flatMap(({ to, serves }) =>
    serves || to === null || may(to, false) ? [] : [to],
  );
  return { statements, grantors, losing: [...new Set(losing)] };
}

function openingFinding(opening: SchemaOpening, migrator: string | null): Finding {
  const { spelled } = opening;
  const grant = `grant create on schema ${spelled} to `;
  const { statements, grantors, losing } = closing(opening, migrator);
  const loses =
    losing.length === 0
      ? ''
      : `cascade takes it from ${singleLine(losing.join(', '))} too, to whom it was handed on; `;
  const runsAs =
    grantors.length === 0
      ? `${singleLine(opening.owner)}, which owns the schema`
      : `a superuser, since ${singleLine(grantors.join(', '))} gave the right too, and the owner's revoke leaves that grant${statements.includes(`set role ${HELPER}`) ? ` (${HELPER} is there for this line alone: a superuser's own revoke would act as the owner)` : ''}`;
  const unknown =
    migrator === null
      ? `a role that migrates and owns no schema needs ${grant}that role first; `
      : '';
  return {
    code: 'X_DB_ROW_SECURITY_BYPASSED',
    cause: `database.rowSecurity is on and the serving role ${JSON.stringify(opening.role)} may create in schema ${JSON.stringify(opening.schema)}, where migrations work, and a role that serves is to make nothing there`,
    fix: `psql "$DATABASE_URL" -c ${quoteArg(statements.join('; '))}   # DATABASE_URL as ${runsAs}; ${unknown}${loses}another tool that creates there needs a grant of its own first`,
    docs: errorDocsUrl('X_DB_ROW_SECURITY_BYPASSED'),
    at: APP_CONFIG_FILE,
  };
}

/**
 * The repository scopes every entity read by its tenant column; a raw `sql\`…\`` statement is
 * outside that scope, and only the database's own policy (`database.rowSecurity`) holds there. Off
 * with no raw tenant SQL is a decision with nothing riding on it, and is not reported.
 */
export function rowSecurityOffFindings(fact: RowSecurityOffFact): readonly Finding[] {
  if (fact.declared) return fact.openings ?? [];
  if (fact.touches.length === 0) return [];
  const tables = [...new Set(fact.touches.map((touch) => touch.table))].sort();
  const sites = fact.touches.slice(0, 5).map((touch) => `${touch.at} (${touch.table})`);
  return [
    {
      code: ROW_SECURITY_OFF,
      cause: `database.rowSecurity is off and ${fact.touches.length} raw sql statement(s) name tenant table(s) ${tables.join(', ')} — ${sites.join(', ')}: the repository's tenant scope does not reach a raw statement, so one missing tenant predicate reads every tenant's rows`,
      fix: `database: { rowSecurity: true }   # in defineConfig, ${APP_CONFIG_FILE}; then: x db gen "row security" --json && x db migrate --json && x doctor --json`,
      docs: errorDocsUrl(ROW_SECURITY_OFF),
      at: APP_CONFIG_FILE,
    },
  ];
}

/**
 * A tagged `sql` template — `@ultimat3/db`'s, Bun's own `Bun.sql`, or a handle's `tx.sql` — found
 * in the masked text so a quoted or commented one is not one; `mysql\`` is a longer name, not it.
 */
const SQL_TAG = /(?<![\w$])sql\s*`/g;
/** `raw('…')` (a statement) and `identifier('…')` (a table name): SQL built outside a template. */
const SQL_CALL = /(?<![\w$.])(raw|identifier)\s*\(\s*/g;

/** The rule's scan, pure: each raw `sql` template or call in `source` naming one of `tables`. */
export function rawTenantSql(
  path: string,
  source: string,
  tables: ReadonlySet<string>,
): readonly RawTenantSql[] {
  if (tables.size === 0 || !/sql|raw|identifier/.test(source)) return [];
  const masked = maskLiterals(source);
  const text = stripComments(source);
  const found: RawTenantSql[] = [];
  const report = (index: number, named: readonly string[]) => {
    const line = text.slice(0, index).split('\n').length;
    for (const table of new Set(named)) {
      if (tables.has(table)) found.push({ at: `${path}:${line}`, table });
    }
  };
  // `scope` is masked text or a template's own body, `offset` where it starts in `text`.
  const calls = (scope: string, offset: number) => {
    for (const call of scope.matchAll(SQL_CALL)) {
      const open = offset + call.index + call[0].length;
      const quote = text[open];
      if (quote !== "'" && quote !== '"' && quote !== '`') continue;
      const literal = text.slice(open + 1, endOfLiteral(text, open) - 1);
      const named = call[1] === 'raw' ? statementTables(literal) : [literal.toLowerCase()];
      report(offset + call.index, named);
    }
  };
  for (const tag of masked.matchAll(SQL_TAG)) {
    const open = tag.index + tag[0].length - 1;
    const body = text.slice(open + 1, endOfLiteral(text, open) - 1);
    report(tag.index, statementTables(body));
    // Masking blanks a template's `${…}` too: `${identifier('posts')}` is read off the body.
    calls(body, open + 1);
  }
  calls(masked, 0);
  return found;
}

/** Migrations and seeds are SQL by design; tests are fixtures. */
const NOT_JUDGED = /(?:^|\/)(?:migrations|seeds?)\/|\.test\.tsx?$|\.d\.ts$/;

/**
 * The I/O half: the flag, and the app's raw tenant SQL, or what the flag leaves open. An app that
 * will not load declares no tenant table here — `snapshots()` already reports why it will not load.
 */
export async function rowSecurityOffProbe(
  root: string,
  url?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<RowSecurityOffFact> {
  const declared = rowSecurityDeclared(await loadAppConfig(root).catch(() => undefined));
  if (declared) return { declared, touches: [], openings: await schemaOpenings(url, env) };
  const loaded = await loadApp(root);
  if (loaded.findings.length > 0) return { declared, touches: [] };
  const tables = new Set(describeTenancy().map((tenant) => tenant.table.toLowerCase()));
  const touches: RawTenantSql[] = [];
  for await (const path of eachSourceFile(root)) {
    if (NOT_JUDGED.test(path)) continue;
    touches.push(...rawTenantSql(path, await Bun.file(join(root, path)).text(), tables));
  }
  return { declared, touches };
}
