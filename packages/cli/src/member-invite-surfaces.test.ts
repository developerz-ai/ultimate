// One mailed invite, for an account that never verified its address and has a password, accepted with
// no session from each place an app can call it: a request, a job, a task's job and a script. Only a
// request has a visitor behind it, so only there is a sign-in asked for; the others join, as they did
// in 33.2.0, and log one warning. Each surface is the framework's own: the HTTP pipeline, a worker's run.

import { afterEach, describe, expect, test } from 'bun:test';
import { defineAuth, defineMemberInvite, memoryAuthAdapter } from '@ultimat3/auth';
import { agentActor, ctxOf, installLogSink, userActor, withChildContext } from '@ultimat3/core';
import { defineHttpConfig, httpServer, jsonResponse } from '@ultimat3/http';
import { executeJob, job, memoryJobDriver, resetJobs, resetTasks, task } from '@ultimat3/jobs';
import { installJobDriver, resetJobDriver } from '@ultimat3/jobs/adapter';
import { t } from '@ultimat3/schema';

const ORG = 'org-1';
const WARNING = 'auth.member_invite.accepted_without_session';
const memberInvite = defineMemberInvite({
  // Its own per evaluation: the registry outlives this module, which `--rerun-each` runs again.
  name: `member-invite-surfaces-${crypto.randomUUID()}`,
  template: 'auth.member-invite',
  ttlMs: 60_000,
});

afterEach(() => {
  resetTasks();
  resetJobs();
  resetJobDriver();
});

type Accept = () => Promise<unknown>;

/** A native handler, and the same one in a scope of its own, as an MCP tool or a nested action has. */
const request = (scoped: boolean) => async (accept: Accept) => {
  const server = httpServer({
    routes: [
      {
        method: 'POST',
        path: '/accept',
        meta: { name: 'accept', auth: 'public' },
        handler: async () => {
          await (scoped
            ? withChildContext({ actor: agentActor({ id: 'tool' }) }, accept)
            : accept());
          return jsonResponse({ joined: true });
        },
      },
    ],
    role: 'web',
    config: defineHttpConfig({ rateLimit: { scope: 'process' }, port: 0 }),
  });
  const response = await server.fetch(new Request('http://app.test/accept', { method: 'POST' }));
  const body = JSON.stringify(await response.json());
  return response.ok ? 'joined' : (/X_[A-Z_]+/.exec(body)?.[0] ?? body);
};

/** Runs what is queued, as a worker does. */
const work = async (
  start: (run: ReturnType<typeof acceptJob>) => Promise<unknown>,
  accept: Accept,
) => {
  const driver = memoryJobDriver();
  installJobDriver(driver);
  const handle = acceptJob(accept);
  await start(handle);
  const [claimed] = await driver.claim({
    queues: ['default'],
    limit: 1,
    workerId: 'w1',
    visibilityTimeoutMs: 60_000,
  });
  if (claimed === undefined) expect.unreachable('nothing was queued');
  const run = await executeJob({ driver, handle, claimed, ctx: ctxOf() });
  return run.outcome === 'completed' ? 'joined' : run.outcome;
};

const acceptJob = (accept: Accept) =>
  job({
    name: 'accept-invite',
    input: t.object({}),
    tenant: 'none',
    idempotencyKey: () => 'once',
    retry: { attempts: 1 },
    run: async () => {
      await accept();
    },
  });

const SURFACES = {
  request: request(false),
  'scope inside a request': request(true),
  job: (accept: Accept) => work((handle) => handle.enqueue({}), accept),
  "task's job": (accept: Accept) =>
    work(
      (handle) =>
        task({
          name: 'nightly-invites',
          cron: '0 3 * * *',
          tz: 'UTC',
          enqueue: () => [[handle, {}]],
        }).enqueue(),
      accept,
    ),
  'job run as the person who accepted': (accept: Accept) =>
    work(
      (handle) => handle.enqueue({}),
      () => withChildContext({ actor: userActor({ id: 'ada' }) }, accept),
    ),
  script: async (accept: Accept) => {
    await accept();
    return 'joined';
  },
} satisfies Readonly<Record<string, (accept: Accept) => Promise<string>>>;

const acceptedFrom = async (surface: (accept: Accept) => Promise<string>) => {
  const adapter = memoryAuthAdapter();
  const auth = defineAuth({ adapter });
  await adapter.createUser({
    id: 'ada',
    email: 'ada@corp.test',
    passwordHash: 'argon2id$set',
    orgId: null,
    roles: [],
    createdAt: new Date(),
  });
  const { token } = await memberInvite.invite(
    auth,
    { send: async () => {} },
    { orgId: ORG, email: 'ada@corp.test', locale: 'en' },
  );
  const lines: string[] = [];
  const restore = installLogSink((line) => lines.push(line));
  try {
    const answer = await surface(() =>
      memberInvite.accept(auth, { orgId: ORG, token, userId: 'ada' }),
    );
    const org = (await adapter.findUserById('ada'))?.orgId;
    return { answer, org, warned: lines.filter((line) => line.includes(WARNING)).length };
  } finally {
    restore();
  }
};

const JOINS = { answer: 'joined', org: ORG };

/** What each surface is answered: only a visitor is asked to sign in, only an unnamed caller warned. */
const EXPECTED: Readonly<Record<keyof typeof SURFACES, Awaited<ReturnType<typeof acceptedFrom>>>> =
  {
    request: { answer: 'X_UNAUTHENTICATED', org: null, warned: 0 },
    'scope inside a request': { answer: 'X_UNAUTHENTICATED', org: null, warned: 0 },
    job: { ...JOINS, warned: 1 },
    "task's job": { ...JOINS, warned: 1 },
    'job run as the person who accepted': { ...JOINS, warned: 0 },
    script: { ...JOINS, warned: 1 },
  };

describe('a member invite accepted with no session', () => {
  for (const [name, surface] of Object.entries(SURFACES)) {
    test(`from a ${name}`, async () => {
      expect(await acceptedFrom(surface)).toEqual(EXPECTED[name as keyof typeof SURFACES]);
    });
  }
});
