// The seam `runDoctor` reads instead of the environment, and the real one over this machine: every
// fact `x doctor` judges is reached through `DoctorProbe`, so every rule is testable with a stub.

// why: Bun has no synchronous file-exists or path-join API; the probe answers `exists` synchronously.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { PGLITE_PACKAGE } from '@ultimat3/db';
import { loadApp } from './app-load';
import { findAppRoot } from './app-root';
import { checkMigrationSnapshots } from './db-snapshot';
import type { PortOwner } from './dev-lock-holder-dir';
import { portOwner } from './dev-lock-holder-dir';
import { unlistedPrimitiveFindings } from './doctor-api-listing';
import { type AuthStorageFact, authStorageProbe } from './doctor-auth';
import type { EmbeddedDatabase } from './doctor-database';
import { externalUrl, installedAbove, probeDatabase } from './doctor-database';
import type { AppEnvNamesFact } from './doctor-env-reserved';
import { appEnvNamesProbe, NO_APP_ENV_NAMES } from './doctor-env-reserved';
import { unflooredStepsProbe } from './doctor-floor';
import type { OfflineFallbackFact } from './doctor-offline';
import { offlineFallbackProbe } from './doctor-offline';
import type { PinFact } from './doctor-pins';
import { pinProbe } from './doctor-pins';
import type { PoolerFact } from './doctor-pooler';
import { poolerProbe } from './doctor-pooler';
import type { RowSecurityOffFact } from './doctor-row-security';
import { rowSecurityOffProbe, rowSecurityProbe } from './doctor-row-security';
import type { SealedKeysFact } from './doctor-sealed';
import { sealedKeysProbe } from './doctor-sealed';
import { type SignInFact, signInProbe } from './doctor-sign-in';
import { typescriptProbe } from './doctor-typescript';
import { exec } from './exec';
import { machineSecretFindings } from './framework-env';
import { driverUnset } from './merge-driver-config';
import { catalogFileFindings, unmergedFindings } from './merge-state';
import type { Finding } from './output';
import { portFree } from './port-probe';
import { withAppTls } from './runtime-database-ssl';
import { checkMigrationDrift } from './schema-drift';
import type { TypescriptLag } from './typescript-floor';
import type { VerifyStepName } from './verify-step';

/**
 * The injection seam `runDoctor` reads instead of the environment. Not a semver surface —
 * `wiki/Upgrading.md` covers `X_*` codes, the eight primitive shapes, the `x` CLI surface, the
 * tier table and `app.config.ts` fields, and not this — so a new fact the probe must report is a
 * REQUIRED field: an optional one lets an implementation skip the check and still typecheck.
 */
export interface DoctorProbe {
  readonly bunVersion: string;
  /** App root, or undefined when the command runs outside an app. */
  readonly root: string | undefined;
  readonly port: number;
  /** `APP_URL` as this environment declares it; `undefined` when unset. */
  readonly appUrl: string | undefined;
  /**
   * The framework's own secrets this machine lacks — `framework-env.ts`'s
   * `machineSecretFindings`, gated by `namedDeployed`: only an environment NAMED staging or
   * production (an unnamed developer shell owes nothing; `x env check` is the fail-closed answer
   * under `CI` only — elsewhere it checks an unnamed shell as development, as `x dev` runs).
   * The list's own `needed`/`unsafe` decide; doctor reports.
   */
  readonly frameworkFindings: readonly Finding[];
  exists(relativePath: string): boolean;
  portFree(port: number): Promise<boolean>;
  /**
   * Who holds a taken port: another checkout's server is a warning, this one's a finding. This and
   * the two merge facts below are optional against the rule above: the type is exported, and the
   * public-API lock reads a required member added on `main` as a break. Absent asks the OS.
   */
  readonly portOwner?: (port: number) => Promise<PortOwner>;
  /**
   * Is the configured database reachable, and what refused? `null` is "reachable, or there is
   * nothing external to reach" — an unset `DATABASE_URL` is embedded PGlite, which `x dev` owns
   * and which a probe would take the single-writer lock on.
   *
   * Until this existed `x doctor` answered "no findings — environment is shippable" against
   * `DATABASE_URL=postgres://nope:nope@localhost:5432/nope`, while `x db migrate` on the same env
   * correctly answered `X_DB_UNAVAILABLE` (#F5).
   */
  database(): Promise<Finding | null>;
  /**
   * Is the EMBEDDED database usable, and is it the one this environment would open? A FACT and not
   * a finding, the split `offlineFallback` makes below: reaching a module resolver is IO, and what
   * an unresolvable optional peer MEANS is a pure rule with a pure test.
   *
   * `database()` answers `null` the moment `DATABASE_URL` is unset — which is exactly a bare VM,
   * the configuration `x dev` invents a database FOR — so until this existed `x doctor` was silent
   * about the only database a fresh box has. `bin/setup` found out instead, at `x db migrate`.
   */
  embeddedDatabase(): Promise<EmbeddedDatabase>;
  drift(): Promise<readonly Finding[]>;
  /**
   * The other half of the migrations directory: a newest migration with no `.snapshot.json`, which
   * is what `x db gen` refuses on. Separate from `drift()` because they are separate questions with
   * separate remedies — one is "generate a migration", the other is "this migration is incomplete".
   */
  snapshots(): Promise<readonly Finding[]>;
  /**
   * What the app declared as its offline fallback, and which routes it really serves. A FACT and
   * not a finding, because deciding is `offlineFallbackFinding`'s and this seam's whole job is
   * reaching the disk — the same split `drift()` makes one question over.
   */
  offlineFallback(): Promise<OfflineFallbackFact>;
  /**
   * The app's `.sealed()` columns and the master keys this environment declares. A FACT, for the
   * reason `offlineFallback` is one: loading the app and opening the secrets file is IO, and what
   * a retired key beside a sealed column means is `sealedKeyFindings`' pure rule.
   */
  sealedKeys(): Promise<SealedKeysFact>;
  /**
   * What an upgrade left in the auth tables for an operator to finish: unsealed second-factor
   * secrets, and tables no release reads. Asked of an external database only.
   */
  authStorage(): Promise<AuthStorageFact>;
  /** The statement bound the session really reads, and what a pooler refused (`doctor-pooler.ts`). */
  pooler(): Promise<PoolerFact>;
  /** Each manifest whose `typescript` range lags the scaffold's (`doctor-typescript.ts`). */
  typescript(): Promise<readonly TypescriptLag[]>;
  /** With `database.rowSecurity` on, whether the serving role is exempt (`doctor-row-security.ts`). */
  rowSecurity?(): Promise<readonly Finding[]>;
  /**
   * With it off, the raw `sql` statements that name a tenant table; with it on, the schemas the
   * serving role may create in. Both warn (`doctor-row-security.ts`).
   */
  rowSecurityOff(): Promise<RowSecurityOffFact>;
  /** The app's own env names, declared and sealed (`doctor-env-reserved.ts`). */
  envNames(): Promise<AppEnvNamesFact>;
  /** Every `@ultimat3/*` pin and the version installed for it (`doctor-pins.ts`). */
  pins(): Promise<PinFact>;
  /** The gate steps that apply here and `x.verify.json` does not floor (`doctor-floor.ts`). */
  unflooredSteps(): Promise<readonly VerifyStepName[]>;
  /** What a merge left: unmerged paths, catalogs that do not parse (`merge-state.ts`). Absent: none. */
  readonly mergeState?: () => Promise<readonly Finding[]>;
  /** Whether `.gitattributes` names a merge driver this clone has not installed. Absent: no. */
  readonly mergeDriverUnset?: () => Promise<boolean>;
  /** Actions and queries no `defineApi()` lists (`doctor-api-listing.ts`). Absent: none. */
  readonly unlistedPrimitives?: () => Promise<readonly Finding[]>;
  /** The gated pages and where a refused browser is sent (`doctor-sign-in.ts`). Absent: not judged. */
  readonly signIn?: () => Promise<SignInFact>;
}

export function probeFor(
  cwd: string,
  bunVersion: string,
  port: number,
  // The environment `doctorPort` read `PORT` from, so `APP_URL` is judged against the same one.
  env: Readonly<Record<string, string | undefined>> = process.env,
): DoctorProbe {
  const root = findAppRoot(cwd)?.dir;
  // As the boot dials it: `database.ssl` requires TLS where the URL and `PGSSLMODE` state no mode,
  // so a probe never answers green over a connection the app itself would refuse to make.
  const databaseUrl = (): Promise<string | undefined> =>
    withAppTls(root, process.env['DATABASE_URL'], env);
  return {
    bunVersion,
    root,
    port,
    appUrl: env['APP_URL'],
    frameworkFindings: machineSecretFindings(env),
    exists: (relativePath) => (root === undefined ? false : existsSync(join(root, relativePath))),
    portFree,
    portOwner,
    database: async () => probeDatabase(await databaseUrl(), env),
    // `root ?? cwd` because the walk needs a directory that exists; outside an app `runDoctor`
    // returns on `X_NOT_IN_APP` before this is ever asked, so the value only has to be honest.
    embeddedDatabase: async () => ({
      selected: externalUrl(process.env['DATABASE_URL']) === undefined,
      resolved: installedAbove(root ?? cwd, PGLITE_PACKAGE),
    }),
    // A module that did not load declares nothing: its table reads as dropped, and the drift fix
    // writes that migration. The load finding (below) is the one instruction until it loads.
    drift: async () =>
      root === undefined || (await loadFindings(root)).length > 0 ? [] : checkMigrationDrift(root),
    // The load half too: `X_CLI_UNEXPECTED` used to send a reader here and find this silent.
    snapshots: async () =>
      root === undefined
        ? []
        : [...(await loadFindings(root)), ...(await checkMigrationSnapshots(root))],
    // `routes: undefined` outside an app is "not judged", which is what the caller already is:
    // `runDoctor` returns on `X_NOT_IN_APP` before this can be asked.
    offlineFallback: async () =>
      root === undefined ? { fallback: null, routes: undefined } : offlineFallbackProbe(root),
    sealedKeys: async () =>
      root === undefined ? { columns: undefined, keys: undefined } : sealedKeysProbe(root),
    authStorage: async () => authStorageProbe(await databaseUrl(), env),
    pooler: async () => poolerProbe(await databaseUrl(), env),
    typescript: async () => (root === undefined ? [] : typescriptProbe(root)),
    rowSecurity: async () =>
      root === undefined ? [] : rowSecurityProbe(root, await databaseUrl(), env),
    rowSecurityOff: async () =>
      root === undefined
        ? { declared: false, touches: [] }
        : rowSecurityOffProbe(root, await databaseUrl(), env),
    envNames: async () => (root === undefined ? NO_APP_ENV_NAMES : appEnvNamesProbe(root, env)),
    pins: async () => (root === undefined ? { pins: [], installed: new Map() } : pinProbe(root)),
    unflooredSteps: async () => (root === undefined ? [] : unflooredStepsProbe(root)),
    mergeState: async () =>
      root === undefined
        ? []
        : [...(await unmergedFindings(root)), ...(await catalogFileFindings(root))],
    mergeDriverUnset: async () => (root === undefined ? false : driverUnset(root, exec)),
    unlistedPrimitives: async () => (root === undefined ? [] : unlistedPrimitiveFindings(root)),
    signIn: async () =>
      root === undefined ? { signInPath: null, gated: undefined } : signInProbe(root),
  };
}

/** Every module that did not load, with its file and line. An app with no module yet has none. */
const loadFindings = async (root: string): Promise<readonly Finding[]> =>
  (await loadApp(root)).findings.filter((finding) => finding.code !== 'X_APP_EMPTY');
