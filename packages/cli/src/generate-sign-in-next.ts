// What stands between `x g sign-in --password` and a signed-in page, in the order it has to run and
// only what this app still lacks: the seed that writes a person, and a running `x dev`. Read off the
// disk and the lock, so a line that would refuse (a seed beside an `x dev` that holds the embedded
// database) is never the one printed.

import { t } from '@ultimat3/schema';
import { liveDevLockChecked } from './dev-lock-live';
import { appDisk } from './generate-disk';
import { MIGRATIONS_DIR } from './migrations';
import { type Env, resolveServices } from './runtime-bindings';
import { portFromEnv } from './serve-env';
import { SIGN_IN_SEED } from './templates/sign-in-seed';
import { SIGN_IN_PATH } from './templates/sign-in-shared';
import { parseJson } from './upgrade-registry';

export interface SignInNext {
  /** `x …` as every throw site writes it; the caller spells each for its reader. */
  readonly steps: readonly string[];
  /** Where the page answers once the steps have run. */
  readonly url: string;
}

const MANIFEST = t.object({ scripts: t.optional(t.record(t.string)) });

/** `bun run setup` is `x new`'s one way from a clone to a database: it migrates and runs every seed. */
async function neverSetUp(root: string): Promise<boolean> {
  for await (const _ of new Bun.Glob(`${MIGRATIONS_DIR}/*.sql`).scan({ cwd: root })) return false;
  const manifest = MANIFEST.safeParse(parseJson((await appDisk(root).read('package.json')) ?? ''));
  if (manifest.issues !== undefined) return false;
  const { scripts = {} } = manifest.value as {
    readonly scripts?: Readonly<Record<string, string>>;
  };
  return Object.hasOwn(scripts, 'setup');
}

/** For an app the run has just handed the seed: with no person written, no step ends signed in. */
export async function signInNext(root: string, env: Env): Promise<SignInNext> {
  const services = resolveServices(root, env);
  const running = await liveDevLockChecked(services.stateDir);
  const seed = `x db seed ${SIGN_IN_SEED}`;
  // A Postgres takes any number of clients; the embedded database has one, and `x dev` is it.
  if (running !== undefined && services.db.mode !== 'embedded') {
    return { steps: [seed], url: new URL(SIGN_IN_PATH, running.url).href };
  }
  const usual = portFromEnv(env);
  const port = running?.port ?? usual;
  const before =
    running === undefined ? [(await neverSetUp(root)) ? 'bun run setup' : seed] : ['x stop', seed];
  return {
    // Started again where it was: a `--port` is no environment, so a bare `x dev` forgets it.
    steps: [...before, port === usual ? 'x dev' : `x dev --port ${String(port)}`],
    url: `http://localhost:${String(port)}${SIGN_IN_PATH}`,
  };
}
