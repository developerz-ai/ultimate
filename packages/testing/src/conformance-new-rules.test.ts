// A rule a minor adds to a suite below meets drivers apps
// wrote and proved before it existed: said as a warning there, red in this repository and from the
// next major. The new rules are listed, each is shown a driver that breaks it, and one real
// `bun test` process proves the softening. `jobDriverConformance`'s: `job-driver-new-rules.test.ts`.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { recordingClient, setDbClient } from '@ultimat3/db';
import type { Driver, EntityCore, FindManyArgs, Repo } from '@ultimat3/entity';
import { database, memoryDriver, postgresDriver } from '@ultimat3/entity';
import { DRIVER_CAPABILITIES } from '@ultimat3/entity/adapter';
import { AUTH_ADAPTER_CHECKS } from './auth-adapter-conformance';
import { CACHE_TIER_CHECKS } from './cache-tier-conformance';
import { ENTITY_DRIVER_CHECKS } from './entity-conformance-checks';
import { idAt, inOrg } from './entity-conformance-support';
import { runEntityDriverCheck } from './entity-driver-conformance';
import { tempTree } from './temp-tree';
import { TEST_PROOF_ENV } from './test-proof';
import { testWarningsIn } from './test-warning';
import { TRANSPORT_CHECKS } from './transport-conformance';

const NONE_ROWS =
  'a none hop answers the rows with no related row, a NULL, a deleted one and another org’s not counting';
const NONE_NULL =
  'a none hop answers a row whose own column is NULL: it names nothing, so nothing is related';
const GROUPS =
  'aggregateBy answers one row per combination, each measure under its own filter, null last';
const BUCKETS = 'aggregateBy groups an amount by its currency and a time by the bucket’s own zone';
const GROUPS_SCOPE =
  'aggregateBy with no actor on a tenant table is refused, and over no rows answers none';
const NONE_SCOPE =
  'a none hop out of a request must name its target’s tenant, as a read of it must';
const DISTINCT =
  'countDistinct counts the different values, a NULL and a hidden row not among them';

/** Of the entity suite: every rule since 33.4, and how many it held a driver to by then. */
const ADDED = [GROUPS, BUCKETS, GROUPS_SCOPE, DISTINCT, NONE_ROWS, NONE_NULL, NONE_SCOPE];
const HELD_ENTITY = 264;
/** Of the auth suite, and the rules on a member no adapter had by then: nobody's proof can break by them. */
const HELD_AUTH = 41;
const ON_A_NEW_MEMBER = AUTH_ADAPTER_CHECKS.filter(
  ({ name }) => name.includes('enrolments of one') || name.startsWith('replaceSecondFactor '),
);
const HELD_TRANSPORT = 9;
const HELD_CACHE = 8;
const LIFETIMES =
  'shared: a member lasts the ttl it was put with, a longer or a shorter one beside it, and a touch renews it';
const EXPIRY = 'an entry is a hit until its ttl has passed, and a miss after it';
const ORG_KEYS =
  'listApiKeys answers an org’s keys too: its own and its members’, ended ones, no other org';

test('every check added since 33.4 is marked as one', () => {
  const added = (
    checks: readonly { readonly name: string; readonly addedInMinor?: true | undefined }[],
  ) => checks.filter((check) => check.addedInMinor === true).map((check) => check.name);
  expect(added(ENTITY_DRIVER_CHECKS)).toEqual(ADDED);
  expect(ENTITY_DRIVER_CHECKS.length - ADDED.length).toBe(HELD_ENTITY);
  expect(added(AUTH_ADAPTER_CHECKS)).toEqual([ORG_KEYS]);
  expect(ON_A_NEW_MEMBER).toHaveLength(2);
  expect(AUTH_ADAPTER_CHECKS.length - 1 - ON_A_NEW_MEMBER.length).toBe(HELD_AUTH);
  expect(added(TRANSPORT_CHECKS)).toEqual([LIFETIMES]);
  expect(TRANSPORT_CHECKS.length - 1).toBe(HELD_TRANSPORT);
  expect(added(CACHE_TIER_CHECKS)).toEqual([EXPIRY]);
  expect(CACHE_TIER_CHECKS.length - 1).toBe(HELD_CACHE);
});

/** `memoryDriver()` with each repository's members replaced by what `over` makes of them. */
const memoryBut = (over: (repo: Repo<never>) => Partial<Repo<never>>): Driver => {
  const inner = memoryDriver();
  return {
    ...inner,
    repo: <Row>(entity: EntityCore<Row>): Repo<Row> => {
      const repo = inner.repo(entity);
      return { ...repo, ...over(repo as unknown as Repo<never>) } as Repo<Row>;
    },
  };
};

const withoutHops = (args: FindManyArgs | undefined): FindManyArgs => ({
  ...args,
  where: (args?.where ?? []).filter((predicate) => predicate.op !== 'none'),
});

/** Drops the hop it does not know, as a store that skips an unknown operator does. */
const ignoresHops = () =>
  memoryBut((repo) => ({
    findMany: (args) => repo.findMany(withoutHops(args)),
    count: (args) => repo.count(withoutHops(args)),
  }));

/** Answers nothing where a read names no tenant, which is a page with no rows and not a refusal. */
const emptyWhereUnscoped = () =>
  memoryBut((repo) => ({
    findMany: async (args) => {
      try {
        return await repo.findMany(args);
      } catch {
        return { rows: [], nextCursor: null, hasMore: false };
      }
    },
    aggregateBy: async (spec, args) => {
      try {
        return (await repo.aggregateBy?.(spec, args)) ?? [];
      } catch {
        return [];
      }
    },
  }));

const BREAKS: readonly (readonly [string, string, () => Driver])[] = [
  ['ignores a hop it does not know', NONE_ROWS, ignoresHops],
  ['ignores a hop it does not know', NONE_NULL, ignoresHops],
  ['answers nothing where no tenant is named', NONE_SCOPE, emptyWhereUnscoped],
  ['answers nothing where no tenant is named', GROUPS_SCOPE, emptyWhereUnscoped],
  [
    'answers a group for no rows',
    GROUPS_SCOPE,
    () =>
      memoryBut((repo) => ({
        aggregateBy: async (spec, args) => {
          const groups = (await repo.aggregateBy?.(spec, args)) ?? [];
          return groups.length > 0 ? groups : [{ status: null, n: 0 }];
        },
      })),
  ],
  [
    'forgets a measure’s filter',
    GROUPS,
    () =>
      memoryBut((repo) => ({
        aggregateBy: async (spec, args) => {
          const measures = Object.fromEntries(
            Object.entries(spec.measures).map(([name, { where: _dropped, ...rest }]) => [
              name,
              rest,
            ]),
          );
          return (await repo.aggregateBy?.({ ...spec, measures }, args)) ?? [];
        },
      })),
  ],
  [
    'cuts its days in UTC',
    BUCKETS,
    () =>
      memoryBut((repo) => ({
        aggregateBy: async (spec, args) =>
          (await repo.aggregateBy?.(
            {
              ...spec,
              bucket: spec.bucket === undefined ? undefined : { ...spec.bucket, timeZone: 'UTC' },
            },
            args,
          )) ?? [],
      })),
  ],
  [
    'counts a deleted row’s value too',
    DISTINCT,
    () =>
      memoryBut((repo) => ({
        aggregates: async (measures, args) =>
          (await repo.aggregates?.(measures, { ...args, includeDeleted: true })) ?? {},
      })),
  ],
  [
    'counts every value as a different one',
    DISTINCT,
    () =>
      memoryBut((repo) => ({
        aggregates: async (measures, args) => {
          const plain = Object.fromEntries(
            Object.entries(measures).map(([name, one]) => [name, { ...one, fn: 'count' as const }]),
          );
          return (await repo.aggregates?.(plain, args)) ?? {};
        },
      })),
  ],
];

describe('each new entity rule finds the driver that breaks it', () => {
  test('there is one for every rule', () => {
    expect([...new Set(BREAKS.map(([, name]) => name))].sort()).toEqual([...ADDED].sort());
  });

  for (const [breaks, name, open] of BREAKS) {
    test(`a driver that ${breaks}: ${name}`, async () => {
      const check = ENTITY_DRIVER_CHECKS.find((each) => each.name === name);
      if (check === undefined) return expect.unreachable(`no check named ${name}`);
      const subject = { capabilities: DRIVER_CAPABILITIES, foreignKeys: false };
      await runEntityDriverCheck(check, { ...subject, open: () => memoryDriver() });
      await expect(runEntityDriverCheck(check, { ...subject, open })).rejects.toThrow();
    });
  }
});

/**
 * Two rules take a refusal by name: a store of an app's may have neither call. This framework's own
 * have both, and one that lost its member would pass every check on the refusal alone.
 */
describe('the built-in drivers refuse neither call the suite lets a store refuse', () => {
  const tables = (name: string) =>
    ENTITY_DRIVER_CHECKS.find((each) => each.name === name)?.entities ??
    expect.unreachable(`no check named ${name}`);

  test.each([
    ['memory', memoryDriver],
    ['postgres', postgresDriver],
  ])('%s', async (_name, open) => {
    const [sales] = tables(GROUPS);
    // Both ends of the hop, as the suite binds them: memory refuses one into a table it was not given.
    const [invoices, payments] = tables(NONE_ROWS);
    if (sales === undefined || invoices === undefined || payments === undefined) {
      return expect.unreachable('no tables');
    }
    expect(typeof open().repo(sales).aggregateBy).toBe('function');
    const client = recordingClient();
    setDbClient(client);
    try {
      const table = database({ invoices, payments }, { driver: open() }).invoices;
      const hop = { column: 'id', entity: 'ec_none_payments', target: 'invoiceId' } as const;
      const unpaid = table.andWhereNode({ none: hop as never, where: [] });
      expect(await inOrg(idAt('a1'), () => unpaid.all())).toEqual([]);
    } finally {
      setDbClient(undefined);
    }
  });
});

describe('a driver written before the rule', () => {
  const tree = tempTree('conformance-rules-', { inPackage: join(import.meta.dir, '..') });
  afterAll(() => tree.dispose());

  /** Both suites, each over a memory driver that breaks one new rule, in a process of their own. */
  const prove = async (proof: 'warn' | 'strict', more = '') => {
    const file = join(tree.path, `${proof}.test.ts`);
    await Bun.write(
      file,
      `import { memoryAuthAdapter } from '@ultimat3/auth';
import { frozenClock } from '@ultimat3/core';
import { memoryDriver } from '@ultimat3/entity';
import { DRIVER_CAPABILITIES } from '@ultimat3/entity/adapter';
import { authAdapterConformance } from '${import.meta.dir}/auth-adapter-conformance';
import { entityDriverConformance } from '${import.meta.dir}/entity-driver-conformance';
import { behavesLike } from '${import.meta.dir}/shared-examples';
behavesLike(entityDriverConformance, () => {
  const inner = memoryDriver();
  const counted = (measures) =>
    Object.fromEntries(Object.entries(measures).map(([name, one]) => [name, { ...one, fn: one.fn === 'countDistinct' ? 'count' : one.fn }]));
  // The member replaced in place: a repository is known by identity to the bulk writes.
  const repo = (entity) => {
    const real = inner.repo(entity);
    const aggregates = real.aggregates.bind(real);
    return Object.assign(real, { aggregates: (measures, args) => aggregates(counted(measures), args) });
  };
  return {
    open: () => ({ ...inner, repo }),
    capabilities: DRIVER_CAPABILITIES,
    foreignKeys: false,
    history: true,
    counters: true,
  };
});
behavesLike(authAdapterConformance, () => {
  const clock = frozenClock('2031-03-04T05:06:07.000Z');
  const adapter = memoryAuthAdapter(clock);
  const all = adapter.listApiKeys.bind(adapter);
  adapter.listApiKeys = async (owner) => (await all(owner)).filter((key) => key.userId === owner);
  return { adapter, clock };
});
${more}`,
    );
    const child = tree.spawn([process.execPath, 'test', file], {
      cwd: tree.path,
      env: { [TEST_PROOF_ENV]: proof, CLAUDECODE: undefined, AGENT: undefined },
      timeout: 60_000,
    });
    const [code, stderr] = await Promise.all([
      child.exited,
      new Response(child.stderr).text(),
      new Response(child.stdout).text(),
    ]);
    return { code, stderr, said: testWarningsIn(stderr) };
  };

  test('is told by each check it breaks, and its suites stay green', async () => {
    // A tier whose clock stands still: its check waits past bun's 5 s, and is a warning all the same.
    const stuck = `import { lruTier } from '@ultimat3/cache';
import { cacheTierConformance } from '${import.meta.dir}/cache-tier-conformance';
behavesLike(cacheTierConformance, () => lruTier({ rng: () => 0, clock: frozenClock(0) }));
`;
    const { code, stderr, said } = await prove('warn', stuck);
    expect([code, stderr]).toEqual([0, expect.stringContaining(' 0 fail')]);
    expect(said).toHaveLength(3);
    expect(said[0]).toStartWith(
      `entityDriverConformance in warn.test.ts: this entity driver breaks "${DISTINCT}"`,
    );
    expect(said[1]).toStartWith(
      `authAdapterConformance in warn.test.ts: this auth adapter breaks "${ORG_KEYS}"`,
    );
    expect(said[2]).toStartWith(
      `cacheTierConformance in warn.test.ts: this cache tier breaks "${EXPIRY}"`,
    );
  }, 90_000);

  test('is red where the proof is strict', async () => {
    const { code, stderr, said } = await prove('strict');
    expect(code).toBe(1);
    expect(stderr).toContain(`(fail) behaves like an entity driver > ${DISTINCT}`);
    expect(stderr).toContain(`(fail) behaves like an auth adapter > ${ORG_KEYS}`);
    expect(said).toEqual([]);
  }, 90_000);
});
