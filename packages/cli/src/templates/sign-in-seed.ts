// The person who can sign in the day `x g sign-in --password` runs: a development seed. The shape
// writes no sign-up page, so every attempt on the page it had just written was a 401, and the one
// call that ends it (`register()`) was named in a paragraph of the CLI reference.

import type { GeneratedFile } from './naming';
import { DATABASE } from './sign-in-action-tests';

/**
 * `seeds/`, never `src/`: the schema hash covers `packages/db/src`, a seed there with it, so the run
 * that wrote one left the app's next gate red on `X_DB_DRIFT` over no change to any table.
 */
const DIR = 'packages/db/seeds';

/** What `x db seed <name>` takes. */
export const SIGN_IN_SEED = 'sign-in';
export const SIGN_IN_SEED_FILE = `${DIR}/sign-in.ts`;
/** Printed after the run, typed on the page: spelled once here, for both. */
export const SIGN_IN_EMAIL = 'member@example.com';
export const SIGN_IN_PASSWORD = 'for development only';

const seedSource =
  (): string => `// The first person who can sign in, in development: \`x g sign-in --password\` writes no sign-up
// page. A \`dev\` seed: where the environment is production, \`x db seed\` leaves it out unless a run
// asks for that tier. Never ask for it on a database people sign in to: this password is in the
// repository. The first person there is yours to make:
// https://github.com/developerz-ai/ultimate/wiki/Auth#create-the-first-user
import { defineAuth, postgresAuthAdapter, register } from '@ultimat3/auth';
import { defineSeed } from '@ultimat3/entity';

export const SIGN_IN_EMAIL = '${SIGN_IN_EMAIL}';
export const SIGN_IN_PASSWORD = '${SIGN_IN_PASSWORD}';

export const signInSeed = defineSeed('${SIGN_IN_SEED}', async ({ id, metrics }) => {
  const auth = defineAuth({ adapter: postgresAuthAdapter() });
  // A second run keeps the person as they are now: another password, other roles, disabled.
  if ((await auth.adapter.findUserByEmail(SIGN_IN_EMAIL)) !== null) {
    metrics.skipped += 1;
    return;
  }
  await register(auth, {
    email: SIGN_IN_EMAIL,
    password: SIGN_IN_PASSWORD,
    // \`apps/web/shared/demo-org.ts\`'s org, whose rows the other seeds write.
    orgId: id('org:demo'),
    // A role \`apps/web/shared/roles.ts\` declares: \`admin\` opens /admin too.
    roles: ['member'],
  });
  metrics.inserted += 1;
});
`;

const seedTest =
  (): string => `// The seeded person signs in with the address and the password the seed names, as a member of the
// demo org, a second run writes nobody, and production leaves it out unless asked for its tier.
import { defineAuth, login, postgresAuthAdapter } from '@ultimat3/auth';
import { migratedDatabase } from '@ultimat3/cli';
import { setDbClient } from '@ultimat3/db';
import { seedId, seedTiersFor } from '@ultimat3/entity';
import { afterAll, beforeAll, expect, reusableDatabase, unitTest } from '@ultimat3/testing';
import { SIGN_IN_EMAIL, SIGN_IN_PASSWORD, signInSeed } from './sign-in';

${DATABASE}

unitTest('the seeded person can sign in, and a second run writes nobody', async () => {
  const first = await signInSeed.run();
  expect(first.metrics).toEqual({ inserted: 1, updated: 0, skipped: 0 });

  const auth = defineAuth({ adapter: postgresAuthAdapter() });
  const { actor } = await login(auth, { email: SIGN_IN_EMAIL, password: SIGN_IN_PASSWORD });
  expect(actor).toMatchObject({ orgId: seedId('org:demo'), roles: ['member'] });

  const again = await signInSeed.run();
  expect(again.metrics).toEqual({ inserted: 0, updated: 0, skipped: 1 });
});

// The password is in the repository: what keeps it out of production is the seed's tier.
unitTest('production does not run this seed by itself', () => {
  expect(seedTiersFor('production')).not.toContain(signInSeed.tier);
});
`;

/** The seed and its test, for an app that has the package \`x db seed\` reads. */
export const signInSeedFiles = (): readonly GeneratedFile[] => [
  { path: SIGN_IN_SEED_FILE, contents: seedSource() },
  { path: `${DIR}/sign-in.test.ts`, contents: seedTest() },
];
