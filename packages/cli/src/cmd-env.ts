// `x env` — the things a typed environment owes an agent: the committed `.env.example` that says
// which variables exist, the answer to "does this process have them?", the deploy's contract
// (`--contract`, `cmd-env-contract.ts`) and (`init`, `cmd-env-init.ts`) the deploy's
// `.env.production`. All read the one `defineEnv` declaration.

// why: Bun ships no path-join primitive, and `.env.example` is written app-root-relative.
import { join } from 'node:path';
import {
  checkEnv,
  ENV_EXAMPLE_PATH,
  ENVIRONMENT_KEY,
  errorDocsUrl,
  maskedEnvValues,
  tryResolveEnvironment,
  UltimateError,
} from '@ultimat3/core';
import { appSecretFacts, envExampleFor, loadEnvSchema } from './app-env';
import { requireAppRoot } from './app-root';
import { envSpec } from './cmd-env-spec';
import type { CliCommand, CommandContext } from './command';
import { needsDevEnvironmentDeclaration } from './dev-environment';
import { frameworkSecretFindings, namesNoEnvironment } from './framework-env';
import { isCi } from './heavy-env';
import { msg } from './messages';
import type { CommandResult, Finding, JsonValue } from './output';
import { flagBool } from './parse';

/**
 * `x env` was run in an app whose `app.config.ts` exports no `envSchema`. Not a silent success:
 * writing a `.env.example` with no variables in it, or reporting "0 declared variables, all
 * present", both read as a working environment declaration to whoever runs the command next.
 *
 * `X_CONFIG_INVALID` is core's code for "a configuration this process cannot boot on — env or
 * `app.config.ts`", which is exactly this; the CLI names it in `CLI_BORROWED_ERROR_CODES` rather
 * than minting a synonym.
 */
export class EnvSchemaMissingError extends UltimateError {
  constructor(input: { subcommand: string }) {
    super({
      code: 'X_CONFIG_INVALID',
      cause: `x env ${input.subcommand} needs the env declaration, and app.config.ts exports no "envSchema"`,
      fix: "export const envSchema = { DATABASE_URL: { type: 'url', description: 'Postgres connection URL' } } satisfies EnvSchema; export const env = defineEnv(envSchema);   // in app.config.ts",
    });
  }
}

/**
 * Every subcommand needs the declaration, and an app without one is a usage error rather than an
 * empty success: `x env example` writing a two-comment file would look like it worked.
 */
async function requireSchema(cwd: string, subcommand: string) {
  const root = requireAppRoot(`env ${subcommand}`, cwd).dir;
  const schema = await loadEnvSchema(root);
  if (schema === undefined) throw new EnvSchemaMissingError({ subcommand });
  return { root, schema };
}

async function writeExample(ctx: CommandContext): Promise<CommandResult> {
  const { root, schema } = await requireSchema(ctx.cwd, 'example');
  const contents = envExampleFor(schema, await appSecretFacts(root));
  const path = join(root, ENV_EXAMPLE_PATH);
  const file = Bun.file(path);
  const fresh = (await file.exists()) && (await file.text()) === contents;
  if (!fresh) await Bun.write(path, contents);
  const count = Object.keys(schema).length;
  return {
    ok: true,
    command: 'env',
    summary: fresh
      ? msg('cli.env.fresh', { path: ENV_EXAMPLE_PATH })
      : msg('cli.env.wrote', { path: ENV_EXAMPLE_PATH, count }),
    data: { path: ENV_EXAMPLE_PATH, variables: count, written: !fresh },
  };
}

/**
 * Does this table get `x dev`'s answer? Only where `x dev` itself would declare `development` —
 * neither `ULTIMATE_ENV` nor `NODE_ENV` set (`needsDevEnvironmentDeclaration`, its one rule) — and
 * not under `CI`, where an unnamed table is a deploy's and stays fail-closed. It was production
 * everywhere, so `x env check` exited 1 on a pristine scaffold whose `x dev` ran clean.
 */
const checkedAsDev = (env: CommandContext['env']): boolean =>
  needsDevEnvironmentDeclaration(env) && !isCi(env);

/**
 * The values are read from the environment the command was handed (`ctx.env`, the process's own
 * in `bin.ts`) — one table for the app's keys and the framework's — and only ever printed through
 * `maskedEnvValues`: `checkEnv().values` holds the actual secrets because `defineEnv()` has to
 * return them, and a `--json` report is the last place a DSN should appear in full.
 *
 * The framework's deploy-required secrets (`framework-env.ts`) are asked exactly where the boot
 * refuses them — outside development/test — so `ULTIMATE_ENV=production x env check` answers what
 * the first deployed boot would, instead of each role crash-looping on one key at a time (#679).
 *
 * WHICH environment, when the table names none (`checkedAsDev`): `x dev`'s own rule on a developer's
 * shell, the boot's fail-closed one under `CI`. A named environment is always checked as named.
 */
async function checkProcessEnv(ctx: CommandContext): Promise<CommandResult> {
  const { root, schema } = await requireSchema(ctx.cwd, 'check');
  const asDev = checkedAsDev(ctx.env);
  const env = asDev ? { ...ctx.env, [ENVIRONMENT_KEY]: 'development' } : ctx.env;
  const report = checkEnv(schema, { env });
  const total = Object.keys(schema).length;
  // A key the app's own declaration already reported is one finding, not two.
  const reported = new Set(report.issues.map((issue) => issue.key));
  // Gated by `deployed()` inside — the boot's own rule, so under CI a table naming no environment
  // is checked as the production process it boots as.
  const framework = frameworkSecretFindings(env, reported, await appSecretFacts(root));
  const findings: readonly Finding[] = [
    ...report.issues.map((issue) => ({
      code: 'X_ENV_MISSING',
      cause: `${issue.key} is ${issue.reason} (expected ${issue.expected})`,
      fix: issue.fix,
      docs: errorDocsUrl('X_ENV_MISSING'),
      at: ENV_EXAMPLE_PATH,
    })),
    ...framework,
  ];
  const ok = findings.length === 0;
  // The count is of DECLARED variables: a framework secret is no key of `envSchema`, so it is
  // named by its code beside the count rather than counted into it ("3 of 2 declared").
  const declared =
    report.issues.length === 0
      ? msg('cli.env.checked', { count: total })
      : msg('cli.env.invalid', { count: report.issues.length, total });
  const verdict =
    framework.length === 0
      ? declared
      : `${declared} — ${framework.map((finding) => finding.code).join(', ')}`;
  return {
    ok,
    command: 'env',
    // `x doctor` asks about this machine and stays quiet on the same shell, so an exit 1 here over
    // a table that named nothing reads as a contradiction until this line says which question ran.
    summary: asDev
      ? `${verdict} — ${msg('cli.env.checkedAsDevelopment')}`
      : namesNoEnvironment(env)
        ? `${verdict} — ${msg('cli.env.checkedAsProduction')}`
        : verdict,
    findings,
    data: {
      variables: total,
      // The environment the answer is for; an unnamed table under CI is the boot's: production.
      environment: tryResolveEnvironment({ env, fallback: 'production' }) ?? null,
      values: maskedEnvValues(schema, report.values) as JsonValue,
      // Beside the verdict, never in `findings`: the app boots with these, so the exit stays 0.
      ...(report.warnings === undefined
        ? {}
        : {
            warnings: report.warnings.map(({ key, expected, fix }) => ({
              code: 'X_ENV_MISSING',
              cause: `${key} is set to no usable value (expected ${expected})`,
              fix,
            })),
          }),
    },
    exitCode: ok ? 0 : 1,
  };
}

export const envCommand: CliCommand = {
  spec: envSpec,
  async run(ctx: CommandContext): Promise<CommandResult> {
    // `subcommand`, never `positionals[0]`: the parser has already lifted a declared subcommand
    // out of the positionals, so reading the array here matches nothing and every invocation
    // silently ran the default.
    const subcommand = ctx.args.subcommand ?? 'check';
    if (subcommand === 'init') return (await import('./cmd-env-init')).initProductionEnv(ctx);
    if (subcommand === 'check' && (flagBool(ctx.args, 'contract') || ctx.args.flags.has('role'))) {
      const contract = await import('./cmd-env-contract');
      // A `--role` with no `--contract` is refused here; past it, the contract was asked for.
      contract.assertRoleNeedsContract(ctx);
      return contract.printEnvContract(ctx);
    }
    return subcommand === 'example' ? writeExample(ctx) : checkProcessEnv(ctx);
  },
};
