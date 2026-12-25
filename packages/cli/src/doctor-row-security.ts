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
  renderFixShellArg,
  resolveRole,
  stripComments,
} from '@ultimat3/core';
import {
  assertRowSecurityBinds,
  assertServingRoleOwnsNothing,
  DbError,
  postgresClient,
  sql,
  statementTables,
} from '@ultimat3/db';
import { describeTenancy } from '@ultimat3/entity';
import { loadAppConfig } from './app-config-load';
import { loadApp } from './app-load';
import type { Finding } from './output';
import { findingFrom } from './output';
import { rowSecurityDeclared } from './row-security-boot';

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

/** A schema of the serving role's path it may create in. */
interface SchemaOpening {
  readonly schema: string;
  readonly role: string;
  /** The schema's owner: the one role the revoke works for. */
  readonly owner: string;
  /** Who holds the right for it, `PUBLIC` apart: the role itself, or a role it is a member of. */
  readonly holder: string;
  /** The owner of a table under a policy; `null` where the schema holds none. */
  readonly migrator: string | null;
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
    const rows = await client.query<SchemaOpening>(sql`
      select n.nspname::text as schema, current_user::text as role,
        pg_get_userbyid(n.nspowner)::text as owner,
        coalesce((select min(r.rolname::text) from aclexplode(n.nspacl) a join pg_roles r on r.oid = a.grantee
          where a.privilege_type = 'CREATE' and pg_has_role(r.oid, 'USAGE')), current_user::text) as holder,
        (select min(pg_get_userbyid(c.relowner)::text) from pg_class c
          where c.relnamespace = n.oid and c.relrowsecurity) as migrator
      from pg_namespace n where n.nspname = any (current_schemas(false))
      and has_schema_privilege(n.oid, 'CREATE') order by 1`);
    const findings = rows.map(openingFinding);
    try {
      await assertServingRoleOwnsNothing(client);
    } catch (error) {
      if (!(error instanceof DbError) || error.code !== 'X_DB_ROW_SECURITY_BYPASSED') throw error;
      findings.push(findingFrom(error));
    }
    return findings;
  } catch (error) {
    // Exempt, or the server did not answer: another probe's finding, both times.
    if (error instanceof DbError) return [];
    throw error;
  } finally {
    await client.close();
  }
}

function openingFinding(opening: SchemaOpening): Finding {
  const schema = renderFixShellArg(opening.schema, '<the schema>');
  const holder = renderFixShellArg(opening.holder, '<the serving role>');
  const migrator = renderFixShellArg(opening.migrator ?? '', '<the migrator>');
  const owner = renderFixShellArg(opening.owner, "the schema's owner");
  return {
    code: 'X_DB_ROW_SECURITY_BYPASSED',
    cause: `database.rowSecurity is on and the serving role ${JSON.stringify(opening.role)} may create in schema ${JSON.stringify(opening.schema)}, where migrations work, and a role that serves is to make nothing there`,
    fix: `psql "$DATABASE_URL" -c 'grant create on schema "${schema}" to "${migrator}"; revoke create on schema "${schema}" from public, "${holder}"'   # DATABASE_URL as ${owner}, which owns the schema; another tool that creates there needs a grant of its own first`,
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
