// What stands between `x g sign-in --password` and a signed-in page, in the order it has to run and
// only what this app still lacks: the seed that writes a person, and a running `x dev`. Read off the
// disk and the lock, so a line that would refuse (a seed beside an `x dev` that holds the embedded
// database) is never the one printed.

import { liveDevLockChecked } from './dev-lock-live';
import { appDisk } from './generate-disk';
import { MIGRATIONS_DIR } from './migrations';
import { type Env, resolveServices } from './runtime-bindings';
import { portFromEnv } from './serve-env';
import { SIGN_IN_SEED, SIGN_IN_SEED_FILE } from './templates/sign-in-seed';
import { SIGN_IN_PATH } from './templates/sign-in-shared';

export interface SignInNext {
  /** `x …` as every throw site writes it; the caller spells each for its reader. */
  readonly steps: readonly string[];
  /** Where the page answers once the steps have run. */
  readonly url: string;
}

/** `bun run setup` is `x new`'s one way from a clone to a database: it migrates and runs every seed. */
async function neverSetUp(root: string): Promise<boolean> {
  for await (const _ of new Bun.Glob(`${MIGRATIONS_DIR}/*.sql`).scan({ cwd: root })) return false;
  return (await appDisk(root).read('package.json'))?.includes('"setup"') === true;
}

/** `undefined` for an app without the seed: nothing this module could name would sign anyone in. */
export async function signInNext(root: string, env: Env): Promise<SignInNext | undefined> {
  if ((await appDisk(root).read(SIGN_IN_SEED_FILE)) === undefined) return undefined;
  const services = resolveServices(root, env);
  const running = await liveDevLockChecked(services.stateDir);
  const origin = running?.url ?? `http://localhost:${String(portFromEnv(env))}`;
  const url = new URL(SIGN_IN_PATH, origin).href;
  const seed = `x db seed ${SIGN_IN_SEED}`;
  if (running === undefined) {
    return { steps: [(await neverSetUp(root)) ? 'bun run setup' : seed, 'x dev'], url };
  }
  // A Postgres takes any number of clients; the embedded database has one, and `x dev` is it.
  return { steps: services.db.mode === 'embedded' ? ['x stop', seed, 'x dev'] : [seed], url };
}
