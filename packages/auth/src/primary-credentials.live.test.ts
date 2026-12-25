// Credentials behind a read replica that has not replayed the last writes: a second database holding
// the rows as they were stands in for it. Every read a sign-in, a session, an api key or the OAuth
// server decides on is the primary's; the one read for display stays the replica's.
//
// Skips unless `TEST_DATABASE_URL` is set. It works in two databases of its own, dropped at the end.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  dbExecutor,
  type ReplicatedClient,
  replicatedClient,
  sql,
  withReplicaReads,
} from '@ultimat3/db';
import type { AuthAdapter } from './adapter';
import { apiKeyResolver } from './api-key-resolver';
import { issueApiKey, revokeApiKey } from './api-keys';
import { type Auth, authenticate, defineAuth, login } from './auth';
import { FAST_PARAMS } from './auth-fixture';
import { postgresAuthServerStore } from './authorization-server-postgres';
import { postgresAuthAdapter } from './builtin-adapter';
import { type Row, SESSION_WITH_USER_COLUMNS, sessionWithUserOf } from './builtin-adapter-rows';
import {
  LIVE_SETUP_MS,
  LIVE_URL,
  type LiveDatabase,
  liveDatabase,
  refusal,
} from './live-database-fixture';
import { hashPassword } from './password';
import { updatePrivileges } from './privileges';
import { createSession } from './session';
import { verifySessionWithUser } from './session-user';

const OLD = 'the-old-password-42';
const NEW = 'the-new-password-43';

describe.skipIf(LIVE_URL === '')('live · credentials while the read replica is behind', () => {
  let primary: LiveDatabase;
  let standby: LiveDatabase;
  let onPrimary: AuthAdapter;
  let onStandby: AuthAdapter;
  let both: ReplicatedClient;
  let adapter: AuthAdapter;
  let auth: Auth;
  let id: string;
  let email: string;

  beforeAll(async () => {
    [primary, standby] = [await liveDatabase('cred_primary'), await liveDatabase('cred_standby')];
    const [up, behind] = [primary.connect('primary'), standby.connect('standby')];
    onPrimary = postgresAuthAdapter(up);
    onStandby = postgresAuthAdapter(behind);
    both = replicatedClient(up, behind);
    adapter = postgresAuthAdapter(both);
    auth = defineAuth({ adapter, password: { params: FAST_PARAMS } });
  }, LIVE_SETUP_MS);
  afterAll(async () => {
    await primary.drop();
    await standby.drop();
  });

  /** The same row on both: what the standby had replayed before the write under test. */
  beforeEach(async () => {
    id = crypto.randomUUID();
    email = `${id}@corp.test`;
    const passwordHash = await hashPassword(OLD, FAST_PARAMS);
    const row = { id, email, passwordHash, orgId: null, roles: [], createdAt: new Date() };
    for (const each of [onPrimary, onStandby]) await each.createUser(row);
  });

  test('a password reset a moment ago refuses the old password and opens to the new one', async () => {
    await updatePrivileges(defineAuth({ adapter: onPrimary }), id, {
      passwordHash: await hashPassword(NEW, FAST_PARAMS),
    });
    const attempt = (password: string) =>
      withReplicaReads(() => refusal(login(auth, { email, password })));
    expect(await attempt(OLD)).toBe('X_UNAUTHENTICATED');
    expect(await onPrimary.listSessions(id)).toEqual([]);
    expect(await attempt(NEW)).toBeNull();
  });

  test('a session, its user and an api key ended a moment ago are refused', async () => {
    const { session, token } = await createSession(defineAuth({ adapter: onPrimary }).sessions, {
      userId: id,
    });
    await onStandby.createSession(session);
    const key = issueApiKey({ env: 'prod', scopes: ['post:read'] });
    for (const each of [onPrimary, onStandby]) await each.putApiKey(key.record);
    const resolve = apiKeyResolver(() => adapter);
    expect(await withReplicaReads(() => resolve(key.plaintext))).not.toBeNull();

    await onPrimary.deleteSession(session.id);
    await revokeApiKey(onPrimary, key.record.id);
    expect(await withReplicaReads(() => refusal(authenticate(auth, token)))).toBe(
      'X_UNAUTHENTICATED',
    );
    expect(await withReplicaReads(() => resolve(key.plaintext))).toBeNull();
  });

  test("the app's own join of a session and its user asks the primary too", async () => {
    const { session, token } = await createSession(defineAuth({ adapter: onPrimary }).sessions, {
      userId: id,
    });
    await onStandby.createSession(session);
    await onPrimary.deleteSession(session.id);
    const read = async (sessionId: string) => {
      const row = await both.one<Row>(sql`
        select ${SESSION_WITH_USER_COLUMNS} from x_sessions s
          left join x_users u on u.id = s.user_id where s.id = ${sessionId}`);
      return row === null ? null : sessionWithUserOf(row);
    };
    const verified = withReplicaReads(() =>
      refusal(verifySessionWithUser(auth.sessions, adapter, token, read)),
    );
    expect(await verified).toBe('X_UNAUTHENTICATED');
  });

  test("a member just taken out of the app's own table is refused: memberOf asks the primary", async () => {
    const org = crypto.randomUUID();
    for (const each of [primary, standby]) {
      const own = each.connect('memberships');
      await own.execute(sql`create table memberships (user_id uuid, org_id uuid)`);
      await own.execute(sql`insert into memberships values (${id}, ${org})`);
    }
    const key = issueApiKey({ env: 'prod', scopes: ['post:read'], userId: id, orgId: org });
    for (const each of [onPrimary, onStandby]) await each.putApiKey(key.record);
    // The app's own query, over the app's own client.
    const resolve = apiKeyResolver(() => adapter, {
      memberOf: async (owner, orgId) =>
        (await both.one(sql`
          select 1 from memberships where user_id = ${owner.id} and org_id = ${orgId}`)) !== null,
    });
    expect(await withReplicaReads(() => resolve(key.plaintext))).not.toBeNull();
    await primary.connect('leaves').execute(sql`delete from memberships where user_id = ${id}`);
    expect(await withReplicaReads(() => resolve(key.plaintext))).toBeNull();
  });

  /** Every read of the seam, by the member that makes it: one added later is asked here too. */
  const READS: readonly (readonly [string, () => Promise<unknown>])[] = [
    ['findUserByEmail', () => adapter.findUserByEmail(email)],
    ['findUserById', () => adapter.findUserById(id)],
    ['findUserByExternalId', () => adapter.findUserByExternalId('x')],
    ['listUsersByOrg', () => adapter.listUsersByOrg(id)],
    ['listUsersWithMfaSecret', () => adapter.listUsersWithMfaSecret()],
    ['getSession', () => adapter.getSession('x')],
    ['getSessionWithUser', async () => adapter.getSessionWithUser?.('x')],
    ['listSessions', () => adapter.listSessions(id)],
    ['listSessionsCreatedBefore', async () => adapter.listSessionsCreatedBefore?.(new Date(0))],
    ['findAccount', () => adapter.findAccount('github', 'x')],
    ['listAccounts', () => adapter.listAccounts(id)],
    ['findVerification', async () => adapter.findVerification?.('password-reset', email, 'x')],
    ['findApiKeyById', () => adapter.findApiKeyById('x')],
    ['listApiKeys', () => adapter.listApiKeys(id)],
    ['listApiKeysByOrg', async () => adapter.listApiKeysByOrg?.(id, { after: null, limit: 1 })],
    ['findPasskey', () => adapter.findPasskey('x')],
    ['listPasskeys', () => adapter.listPasskeys(id)],
    ['listPasskeyEvidence', () => adapter.listPasskeyEvidence('x')],
  ];
  test.each(READS)(
    '%s asks the primary, and the request around it keeps the replica',
    async (_name, read) => {
      const before = both.stats.replica;
      const wrote = await withReplicaReads(async (scope) => {
        await read();
        return scope.wrote;
      });
      expect(both.stats.replica).toBe(before);
      expect(wrote).toBe(false);
    },
  );

  test('findUsersByIds, the names on a page, stays on the replica', async () => {
    const before = both.stats.replica;
    await withReplicaReads(async () => adapter.findUsersByIds?.([id]));
    expect(both.stats.replica).toBe(before + 1);
  });

  test('the OAuth server finds a code approved a moment ago and refuses a token ended a moment ago', async () => {
    const store = (client: () => ReplicatedClient) =>
      postgresAuthServerStore({ executor: dbExecutor(client) });
    const routed = store(() => both);
    const at = new Date();
    const code = {
      codeHash: 'code-1',
      grantId: 'grant-1',
      clientId: 'client-1',
      subject: id,
      scopes: ['post:read'],
      resource: null,
      redirectUri: 'https://client.test/cb',
      codeChallenge: 'challenge',
      expiresAt: new Date(at.getTime() + 60_000),
      usedAt: null,
    };
    await routed.putCode(code);
    expect((await withReplicaReads(() => routed.getCode('code-1')))?.subject).toBe(id);
    const before = both.stats.replica;
    await withReplicaReads(async () => {
      await routed.getClient('client-1');
      await routed.getGrant('grant-1');
      await routed.getToken('token-1');
      await routed.liveGrants?.({ subject: id }, at);
      await routed.deviceByUserCode('user-code');
    });
    expect(both.stats.replica).toBe(before);
  });
});
