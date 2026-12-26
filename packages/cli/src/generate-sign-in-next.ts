// What stands between `x g sign-in --password` and a signed-in page, in the order it has to run. A
// step does nothing where it is done, so none guesses about the database or the app's `setup` script:
// a clone has every migration file and no table. The lock is read, so no line is printed that would
// refuse (a seed beside an `x dev` that holds the embedded database).

import { tryResolveEnvironment } from '@ultimat3/core';
import { seedTiersFor } from '@ultimat3/entity';
import { liveDevLockChecked } from './dev-lock-live';
import { installedAbove } from './doctor-database';
import { MIGRATIONS_DIR } from './migrations';
import { type Env, resolveServices } from './runtime-bindings';
import { portFromEnv } from './serve-env';
import { SIGN_IN_SEED } from './templates/sign-in-seed';
import { SIGN_IN_PATH } from './templates/sign-in-shared';

export interface SignInNext {
  /** `x …` as every throw site writes it; the caller spells each for its reader. */
  readonly steps: readonly string[];
  /** Where the page answers once the steps have run. */
  readonly url: string;
}

async function hasMigration(root: string): Promise<boolean> {
  for await (const _ of new Bun.Glob(`${MIGRATIONS_DIR}/*.sql`).scan({ cwd: root })) return true;
  return false;
}

/** The packages and the first migration by the file each writes: `gen` beside one would add another. */
async function rowSteps(root: string): Promise<readonly string[]> {
  return [
    ...(installedAbove(root, '@ultimat3/cli') ? [] : ['bun install']),
    ...((await hasMigration(root)) ? [] : ['x db gen initial']),
    'x db migrate',
    `x db seed ${SIGN_IN_SEED}`,
  ];
}

/** Whether `x db seed` runs a `dev` seed by its name here; elsewhere it is X_SEED_ENVIRONMENT. */
export function runsSignInSeed(env: Env): boolean {
  const asked = env['ULTIMATE_SEED_TIER'] ?? '';
  if (asked !== '') return asked === 'dev';
  const environment = tryResolveEnvironment({ env });
  return environment !== undefined && seedTiersFor(environment).includes('dev');
}

/** For an app the run has just handed the seed: with no person written, no step ends signed in. */
export async function signInNext(root: string, env: Env): Promise<SignInNext> {
  const services = resolveServices(root, env);
  const running = await liveDevLockChecked(services.stateDir);
  const rows = await rowSteps(root);
  // A Postgres takes any number of clients; the embedded database has one, and `x dev` is it.
  if (running !== undefined && services.db.mode !== 'embedded') {
    return { steps: rows, url: new URL(SIGN_IN_PATH, running.url).href };
  }
  const usual = portFromEnv(env);
  const port = running?.port ?? usual;
  return {
    steps: [
      ...(running === undefined ? [] : ['x stop']),
      ...rows,
      // Started again where it was: a `--port` is no environment, so a bare `x dev` forgets it.
      port === usual ? 'x dev' : `x dev --port ${String(port)}`,
    ],
    url: `http://localhost:${String(port)}${SIGN_IN_PATH}`,
  };
}
