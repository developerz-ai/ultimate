// People sign in while one transaction holds every account's row, on a real server and with fewer
// connections than people: a job that writes roles, a reset somebody left open. Nobody waits for it.
//
// Skips unless `TEST_DATABASE_URL` is set. It works in a database of its own, dropped at the end.

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { raw } from '@ultimat3/db';
import type { AuthAdapter } from './adapter';
import { type Auth, authenticate, defineAuth, login } from './auth';
import { FAST_PARAMS } from './auth-fixture';
import { postgresAuthAdapter } from './builtin-adapter';
import {
  LIVE_SETUP_MS,
  LIVE_URL,
  type LiveDatabase,
  liveDatabase,
  openTransaction,
  refusal,
} from './live-database-fixture';
import { totpCode, totpStep } from './mfa';
import { completeMfa } from './mfa-challenge';
import { mfaChallengeOf } from './mfa-handoff';
import { saveTotpSecret } from './mfa-secret';
import { hashPassword, needsRehash } from './password';

const PASSWORD = 'the-old-password-42';
const SECRET = 'JBSWY3DPEHPK3PXP';
/** Below `FAST_PARAMS`, so a sign-in on it would store a stronger hash: a write on the held row. */
const WEAK = { algorithm: 'argon2id', memoryCost: 4096, timeCost: 1 } as const;

let db: LiveDatabase;
let adapter: AuthAdapter;
let auth: Auth;

beforeAll(async () => {
  if (LIVE_URL === '') return;
  db = await liveDatabase('row_held');
  adapter = postgresAuthAdapter(db.connect('web', { max: 3 }));
  auth = defineAuth({ adapter, password: { params: FAST_PARAMS } });
}, LIVE_SETUP_MS);
afterAll(async () => {
  if (LIVE_URL !== '') await db.drop();
});

const person = async (params: typeof WEAK | typeof FAST_PARAMS): Promise<string> => {
  const id = crypto.randomUUID();
  await adapter.createUser({
    id,
    email: `${id}@corp.test`,
    passwordHash: await hashPassword(PASSWORD, params),
    orgId: null,
    roles: [],
    createdAt: new Date(),
  });
  return id;
};
const signIn = (id: string, password = PASSWORD) =>
  login(auth, { email: `${id}@corp.test`, password });
const upgraded = async (id: string): Promise<boolean> =>
  !needsRehash((await adapter.findUserById(id))?.passwordHash ?? '', FAST_PARAMS);

test.skipIf(LIVE_URL === '')(
  'live · twelve people sign in on three connections while one transaction holds every account',
  async () => {
    const people = await Promise.all(
      Array.from({ length: 12 }, (_, at) => person(at % 2 === 0 ? FAST_PARAMS : WEAK)),
    );
    const [weak, careful] = [people[1] ?? '', await person(FAST_PARAMS)];
    await saveTotpSecret(auth, careful, SECRET);
    const job = await openTransaction(db.connect('job'), (tx) =>
      tx.execute(raw('update x_users set roles = roles')),
    );
    const began = performance.now();
    const signedIn = await Promise.all(people.map((id) => signIn(id)));
    for (const { token } of signedIn) await authenticate(auth, token);
    expect(await refusal(signIn(weak, 'not-the-password-1'))).toBe('X_UNAUTHENTICATED');
    // The second factor too, by the authenticator app.
    const sealed = mfaChallengeOf(await signIn(careful).catch((error: unknown) => error)) ?? '';
    const code = totpCode(SECRET, totpStep(new Date()));
    expect(await refusal(completeMfa(auth, sealed, code))).toBeNull();
    expect(performance.now() - began).toBeLessThan(3_000);
    // The one write a sign-in would make there is left for the next sign-in.
    expect(await upgraded(weak)).toBe(false);
    await job.end();
    await signIn(weak);
    expect(await upgraded(weak)).toBe(true);
  },
);
