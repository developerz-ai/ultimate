// `x env --contract` — the env contract a deploy owes this app: the app's `envSchema`, the
// framework's deploy-required keys (`framework-env.ts`), then every other deploy-contract name the
// framework reads (core's `FRAMEWORK_ENV`) — required or optional, which role reads it, secret or
// not. Projected from those lists, never a fourth; no value is read, so it is safe to print.

import type { Environment, EnvSchema, EnvVarDecl, Role } from '@ultimat3/core';
import { FRAMEWORK_ENV, isRedactedKey, isRole, ROLES } from '@ultimat3/core';
import { appSecretFacts, loadEnvSchema } from './app-env';
import { requireAppRoot } from './app-root';
import type { CommandContext } from './command';
import { BadFlagError } from './errors';
import type { AppSecretFacts } from './framework-env';
import { configOwes, FRAMEWORK_SECRETS } from './framework-env';
import { msg } from './messages';
import type { CommandResult, JsonValue } from './output';
import { flagBool, flagString } from './parse';

/** `required`: every process. `deployed`: only staging/production (or the listed `requiredIn`). */
export type ContractNeed = 'required' | 'deployed' | 'optional';

export interface EnvContractRow {
  readonly key: string;
  /** Whose declaration it is: the app's `envSchema`, or the framework's (`framework-env.ts`). */
  readonly source: 'app' | 'framework';
  readonly need: ContractNeed;
  /** The environments that require a `deployed` key. */
  readonly requiredIn?: readonly Environment[];
  /** The roles that read it — `all`, or the declaration's `role`. */
  readonly roles: readonly Role[] | 'all';
  readonly secret: boolean;
  readonly type: string;
  readonly description?: string;
  /** When a framework key is read at all (object storage off, push on). */
  readonly condition?: string;
  /** The package that reads a framework key, unscoped (`db` is `@ultimat3/db`). */
  readonly owner?: string;
}

/** What `checkEnv` requires of a declaration: absent with no default and not loosened. */
function appNeed(decl: EnvVarDecl): Pick<EnvContractRow, 'need' | 'requiredIn'> {
  if (decl.default !== undefined) return { need: 'optional' };
  if (decl.required !== false) return { need: 'required' };
  return decl.requiredIn === undefined
    ? { need: 'optional' }
    : { need: 'deployed', requiredIn: decl.requiredIn };
}

const rolesOf = (role: EnvVarDecl['role']): readonly Role[] | 'all' =>
  role === undefined ? 'all' : typeof role === 'string' ? [role] : role;

/**
 * The app's declaration, then each framework key this config owes — the order and the filter
 * `.env.example` renders (`framework-env.ts`'s `frameworkSection`) — then the rest of the
 * framework's deploy contract. One key, one row: a key the app's schema declares is the app's row.
 *
 * A framework row's roles are `all`: an owed key because every role refuses to boot without it
 * (`FRAMEWORK_SECRETS[].why`), a contract name because `FRAMEWORK_ENV` records which PACKAGE reads
 * it, not which role, and one image boots every role. Those names are optional — unset, the boot
 * takes its embedded default or leaves the adapter off — and secret by core's one name rule
 * (`isRedactedKey`), the rule that masks them in every log line.
 */
export function envContract(schema: EnvSchema, app: AppSecretFacts): readonly EnvContractRow[] {
  const own = Object.entries(schema).map(
    ([key, decl]): EnvContractRow => ({
      key,
      source: 'app',
      ...appNeed(decl),
      roles: rolesOf(decl.role),
      secret: decl.secret === true,
      type: decl.type,
      ...(decl.description === undefined ? {} : { description: decl.description }),
    }),
  );
  const framework = FRAMEWORK_SECRETS.filter(
    (secret) => !Object.hasOwn(schema, secret.key) && configOwes(secret, app),
  ).map(
    (secret): EnvContractRow => ({
      key: secret.key,
      source: 'framework',
      need: 'deployed',
      requiredIn: ['staging', 'production'],
      roles: 'all',
      secret: secret.secret !== false,
      type: 'string',
      description: secret.why,
      ...(secret.condition === undefined ? {} : { condition: secret.condition }),
    }),
  );
  const listed = new Set([...own, ...framework].map((row) => row.key));
  const contract = FRAMEWORK_ENV.filter(
    (entry) => entry.use === 'contract' && entry.prefix !== true && !listed.has(entry.name),
  ).map(
    (entry): EnvContractRow => ({
      key: entry.name,
      source: 'framework',
      need: 'optional',
      roles: 'all',
      secret: isRedactedKey(entry.name),
      type: 'string',
      owner: entry.owner,
    }),
  );
  return [...own, ...framework, ...contract];
}

/** The rows `role` reads: an `all` row, or one whose roles name it. */
export const contractForRole = (
  rows: readonly EnvContractRow[],
  role: Role,
): readonly EnvContractRow[] =>
  rows.filter((row) => row.roles === 'all' || row.roles.includes(role));

/**
 * `--role` narrows the contract and nothing else: on a plain `x env check` it would be ignored, and
 * a flag that changes nothing is refused rather than dropped (`parse.ts`'s `assertFlagsApply`).
 */
export function assertRoleNeedsContract(ctx: CommandContext): void {
  if (flagString(ctx.args, 'role') === undefined || flagBool(ctx.args, 'contract')) return;
  throw new BadFlagError({
    flag: 'role',
    command: 'env check',
    reason: 'it narrows the env contract, so it is read with --contract only',
    fix: 'x env --contract --role worker --json',
  });
}

/** `--role` from core's closed set; anything else is refused with the set. */
function readRole(ctx: CommandContext): Role | undefined {
  const raw = flagString(ctx.args, 'role');
  if (raw === undefined) return undefined;
  if (isRole(raw)) return raw;
  throw new BadFlagError({
    flag: 'role',
    command: 'env check',
    reason: `"${raw}" is not a role (known: ${ROLES.join(', ')})`,
    fix: 'x env --contract --role worker --json',
  });
}

const counted = (rows: readonly EnvContractRow[], need: ContractNeed): number =>
  rows.filter((row) => row.need === need).length;

export async function printEnvContract(ctx: CommandContext): Promise<CommandResult> {
  const role = readRole(ctx);
  const root = requireAppRoot('env --contract', ctx.cwd).dir;
  // No `envSchema` is no refusal here, as for `x env init`: the framework's keys are still owed.
  const all = envContract((await loadEnvSchema(root)) ?? {}, await appSecretFacts(root));
  const rows = role === undefined ? all : contractForRole(all, role);
  const counts = {
    count: rows.length,
    required: counted(rows, 'required'),
    deployed: counted(rows, 'deployed'),
    optional: counted(rows, 'optional'),
  };
  return {
    ok: true,
    command: 'env',
    summary:
      role === undefined
        ? msg('cli.env.contract', counts)
        : msg('cli.env.contractRole', { ...counts, role }),
    lines: rows.map((row) =>
      msg('cli.env.contractRow', {
        key: row.key,
        need:
          row.need === 'deployed' ? `required in ${(row.requiredIn ?? []).join('/')}` : row.need,
        roles: row.roles === 'all' ? 'every role' : row.roles.join(','),
        secret: row.secret ? ' · secret' : '',
        source: row.source,
      }),
    ),
    data: { role: role ?? null, variables: rows as unknown as JsonValue },
  };
}
