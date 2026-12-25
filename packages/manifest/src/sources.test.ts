// `frameworkSources` is the one place the primitive registries are projected onto the manifest's
// fact shapes, and it is the reason `buildManifest` can stay a pure function of its input. Nothing
// imported this file, so its projection ran only in a real app — where a field it dropped shows up
// as a fact silently missing from a committed `x.manifest.json`.
//
// Registered against the REAL registries, never a fake: a stub that returned descriptor-shaped
// objects would prove the stub, and the projection's whole job is to read the descriptors the
// framework actually produces.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { action, jsonSchemaOf, mutator, resetActions, t } from '@ultimat3/action';
import { registerAction } from '@ultimat3/action/loader';
import { tag } from '@ultimat3/cache';
import { clearRegistry as clearEntities, entity, invariant, text, uuid } from '@ultimat3/entity';
import { job, resetJobs } from '@ultimat3/jobs';
import {
  and,
  can,
  definePermissions,
  knownPermissions,
  permissionDeclarationSites,
  restorePermissions,
} from '@ultimat3/policy';
import { from, query, resetQueries } from '@ultimat3/query';
import { registerQuery } from '@ultimat3/query/loader';
import { channel, clearChannels } from '@ultimat3/realtime';
import { frameworkSources } from './sources';

const APP = { name: 'acme', version: '1.4.2' } as const;

/**
 * The four permissions the fixtures below name. `can()` asserts its permission when the policy is
 * BUILT — which is in `beforeEach` here — and `isKnownPermission` is permissive only while the
 * registry is EMPTY, so a `definePermissions()` any earlier file in this one `bun test` process ran
 * turns strict checking on and every fixture below throws X_PERMISSION_UNKNOWN. Declaring the set
 * this file uses removes the dependency on which files it is sharded with; restoring the ambient
 * set in `afterAll` removes the mirror-image hazard for whatever runs next.
 */
const OWN_PERMISSIONS = ['org:administer', 'post:archive', 'post:publish', 'post:read'] as const;

let ambientPermissions: readonly string[] = [];
let ambientSites: Readonly<Record<string, readonly string[]>> = {};

beforeAll(() => {
  ambientPermissions = knownPermissions();
  ambientSites = permissionDeclarationSites();
  definePermissions([...OWN_PERMISSIONS]);
});

// Every case reads the registries whole and one adds jobs to them, so each starts from this set.
beforeEach(() => {
  clearEntities();
  resetActions();
  resetQueries();
  resetJobs();

  entity('sources_test_post', {
    table: 'sources_test_posts',
    columns: {
      id: uuid().primaryKey(),
      title: text({ max: 80 }),
      // camelCase on purpose: the physical column is snake_case, so a projection reading the
      // PROPERTY instead of the column publishes a name no SQL statement uses.
      authorName: text({ max: 80 }).nullable(),
    },
    invariants: (c) => [invariant('title_present', c.title.trimmed().minLength(1))],
  });

  // Registered SECOND, so the post above stays `entities[0]` for every case that reads it.
  entity('sources_test_secret', {
    shared: 'one credential store for the whole install',
    scan: 'one row per install',
    readOnly: 'written by the install script alone',
    columns: {
      id: uuid().primaryKey(),
      title: text({ max: 80 }),
      // One of each kind, and one renamed: the fact is keyed by the PHYSICAL column, which is the
      // manifest's vocabulary.
      apiToken: text().sealed().column('token_sealed'),
      contactEmail: text().sealed({ lookup: true }),
    },
  });

  // Third: a materialized view over the posts, so the manifest says which entity is no table.
  entity('sources_test_titles', {
    view: { sql: 'select id from sources_test_posts', materialized: true },
    columns: { id: uuid().primaryKey() },
  });

  registerAction(
    'publishSourcesPost',
    action({
      input: t.object({ id: t.uuid }),
      output: t.object({ id: t.uuid }),
      policy: can('post:publish'),
      cache: { invalidates: [tag('feed'), tag('post')] },
      rateLimit: { limit: 1000, windowMs: 60_000 },
      meter: { name: 'publishes', period: 'day', limit: 500 },
      mcp: { expose: true, description: 'publish a draft post' },
      handle: ({ input }) => ({ id: input.id }),
    }),
  );

  registerAction(
    'archiveSourcesPost',
    mutator({
      input: t.object({ id: t.uuid }),
      output: t.object({ id: t.uuid }),
      policy: and(can('post:archive'), can('org:administer')),
      idempotent: true,
      conflict: 'server-wins',
      local: () => undefined,
      server: (_ctx, input) => ({ id: input.id }),
    }),
  );

  // A limit resolved per call: no static pair exists, so only the window is a fact to publish.
  registerAction(
    'throttledSourcesPost',
    action({
      input: t.object({ id: t.uuid }),
      output: t.object({ id: t.uuid }),
      policy: can('post:publish'),
      rateLimit: { limit: () => 5, windowMs: 30_000 },
      handle: ({ input }) => ({ id: input.id }),
    }),
  );

  registerQuery(
    'recentSourcesPosts',
    query({
      input: t.object({ limit: t.number.default(10) }),
      policy: can('post:read'),
      live: true,
      cache: { tags: [tag('feed')] },
      sql: ({ limit }) =>
        // A `RowProvider` is rows or an ASYNC provider; this read is only ever described,
        // never executed, so the rows are the empty literal rather than a sync thunk.
        from<{ id: string }>('sources_test_posts', []).orderBy('id').limit(limit),
    }),
  );

  // Named after `recentSourcesPosts` on purpose: `listQueries` sorts, so the pair proves the
  // projection both ways round without moving the index the tests above read.
  registerQuery(
    'subscribedSourcesPosts',
    query({
      input: t.object({ limit: t.number.default(10) }),
      policy: can('post:read'),
      live: true,
      // The one fact `x db gen` cannot derive: the relation name lives inside `sql:`, which no
      // generator can invoke without valid input (#357).
      subscribes: ['sources_test_posts'],
      sql: ({ limit }) => from<{ id: string }>('sources_test_posts', []).limit(limit),
    }),
  );

  job({
    tenant: 'none',
    name: 'sourcesTestOnboard',
    queue: 'critical',
    input: t.object({ orgId: t.string }),
    idempotencyKey: ({ orgId }) => `onboard:${orgId}`,
    retry: { attempts: 5, backoff: 'exponential' },
    run: () => Promise.resolve(),
  });

  clearChannels();
  channel('sources-feed', {
    params: ['orgId'],
    catchUp: { name: 'recentSourcesPosts' },
    policy: and(can('post:read'), can('org:administer')),
    events: true,
  });
});

afterAll(() => {
  clearChannels();
  clearEntities();
  resetActions();
  resetQueries();
  resetJobs();
  restorePermissions(ambientPermissions, ambientSites);
});

describe('frameworkSources reaches every registry', () => {
  test('each of the four registries contributes its own section', () => {
    const sources = frameworkSources({ app: APP });
    // Not "is defined" — the NAME the registry holds, so a projection wired to the wrong
    // registry (or to none) fails rather than reporting an empty list as success.
    expect(sources.entities?.map((e) => e.name)).toEqual([
      'sources_test_post',
      'sources_test_secret',
      'sources_test_titles',
    ]);
    expect(sources.actions?.map((a) => a.name)).toEqual([
      'archiveSourcesPost',
      'publishSourcesPost',
      'throttledSourcesPost',
    ]);
    expect(sources.queries?.map((q) => q.name)).toEqual([
      'recentSourcesPosts',
      'subscribedSourcesPosts',
    ]);
    expect(sources.jobs?.map((j) => j.name)).toEqual(['sourcesTestOnboard']);
    expect(sources.app).toBe(APP);
  });

  test('the caller-supplied halves pass through, and default to empty rather than absent', () => {
    // Routes live in `@ultimat3/render` and policies are assembled per app — neither is a
    // registry this tier may read, so both arrive as arguments.
    const routes = [{ url: '/posts', render: 'isr' as const }];
    const policies = [{ permission: 'post:publish', enforcedIn: ['http'] }];
    const supplied = frameworkSources({ app: APP, routes, policies, locales: ['en', 'de'] });
    expect(supplied.routes).toEqual(routes);
    expect(supplied.policies).toEqual(policies);
    expect(supplied.locales).toEqual(['en', 'de']);

    const bare = frameworkSources({ app: APP });
    // `[]` and not `undefined`: `buildManifest` writes an empty array either way, but a caller
    // reading `sources.routes.length` must not have to guard.
    expect(bare.routes).toEqual([]);
    expect(bare.policies).toEqual([]);
    expect(bare.tasks).toEqual([]);
    expect(bare.locales).toEqual([]);
    expect(bare.errorCodes).toEqual([]);
  });
});

describe('the entity projection', () => {
  test('renames the descriptor fields the manifest publishes under other names', () => {
    const fact = frameworkSources({ app: APP }).entities?.[0];
    expect(fact?.table).toBe('sources_test_posts');
    // An invariant crosses as its NAME alone — the predicate is code and cannot be a JSON fact.
    expect(fact?.invariants).toEqual(['title_present']);
    // `column` -> `name`, `kind` -> `type`, and `notNull` INVERTED into `nullable`.
    expect(fact?.columns).toEqual([
      // `hasDefault` only where the column HAS one (the generated uuid key), so a column without
      // stays byte-identical in a file reviewed by hand.
      { name: 'id', type: 'uuid', nullable: false, primaryKey: true, hasDefault: true },
      { name: 'title', type: 'text', nullable: false, primaryKey: false },
      { name: 'author_name', type: 'text', nullable: true, primaryKey: false },
    ]);
  });

  test('a sealed column says so, by its kind — and a plain one carries no `sealed` key at all', () => {
    const secret = frameworkSources({ app: APP }).entities?.find(
      (one) => one.name === 'sources_test_secret',
    );
    const columns = secret?.columns ?? [];
    const byName = new Map(columns.map((column) => [column.name, column]));
    expect(byName.get('token_sealed')?.sealed).toBe('opaque');
    expect(byName.get('contact_email')?.sealed).toBe('lookup');
    // Still `text`: sealing changes what the column holds, never its SQL type.
    expect(byName.get('token_sealed')?.type).toBe('text');
    const title = byName.get('title') ?? expect.unreachable('no title column');
    expect(Object.hasOwn(title, 'sealed')).toBe(false);
  });

  test('a shared reason is carried; an entity that declared none carries no `shared` key', () => {
    const entities = frameworkSources({ app: APP }).entities ?? [];
    const secret = entities.find((one) => one.name === 'sources_test_secret');
    expect(secret?.shared).toBe('one credential store for the whole install');
    expect(Object.hasOwn(entities[0] ?? {}, 'shared')).toBe(false);
  });

  test('a scan reason is carried; an entity that declared none carries no `scan` key', () => {
    const entities = frameworkSources({ app: APP }).entities ?? [];
    const secret = entities.find((one) => one.name === 'sources_test_secret');
    expect(secret?.scan).toBe('one row per install');
    expect(Object.hasOwn(entities[0] ?? {}, 'scan')).toBe(false);
  });

  test('a readOnly reason is carried; an entity that declared none carries no `readOnly` key', () => {
    const entities = frameworkSources({ app: APP }).entities ?? [];
    const secret = entities.find((one) => one.name === 'sources_test_secret');
    expect(secret?.readOnly).toBe('written by the install script alone');
    expect(Object.hasOwn(entities[0] ?? {}, 'readOnly')).toBe(false);
  });

  test('a view entity says it is one, and whether it is stored; a table carries no `view` key', () => {
    const entities = frameworkSources({ app: APP }).entities ?? [];
    expect(entities.find((one) => one.name === 'sources_test_titles')?.view).toEqual({
      materialized: true,
    });
    expect(Object.hasOwn(entities[0] ?? {}, 'view')).toBe(false);
  });

  test('a column with no foreign key carries no `references` key at all', () => {
    const fact = frameworkSources({ app: APP }).entities?.[0];
    // The descriptor's `references` is `null`; writing that through would add a null per column
    // to a file reviewed by hand.
    expect(fact?.columns.every((column) => !('references' in column))).toBe(true);
  });
});

describe('the action projection', () => {
  const factFor = (name: string) =>
    frameworkSources({ app: APP }).actions?.find((a) => a.name === name);

  test('the policy LABEL and the flattened permissions are both carried', () => {
    const fact = factFor('publishSourcesPost');
    expect(fact?.policy).toBe('post:publish');
    expect(fact?.permissions).toEqual(['post:publish']);
    // A COMPOSITE is where the two fields stop agreeing: the label is not a permission and
    // matches no grant, so a projection reading `capability` into both publishes one fictional
    // entry and drops the two real ones.
    const composite = factFor('archiveSourcesPost');
    expect(composite?.policy).toBe('and(post:archive, org:administer)');
    expect(composite?.permissions).toEqual(['org:administer', 'post:archive']);
    expect(composite?.policyTree).toEqual({ and: ['post:archive', 'org:administer'] });
    expect(fact?.cacheInvalidates).toEqual(['feed', 'post']);
    expect(fact?.input).toMatchObject({ type: 'object' });
    expect(fact?.output).toMatchObject({ type: 'object' });
  });

  test('a declared meter is projected as describe() publishes it, zone included', () => {
    expect(factFor('publishSourcesPost')?.meter).toEqual({
      name: 'publishes',
      period: 'day',
      timeZone: 'UTC',
      limit: 500,
      warnAt: null,
    });
  });

  // Dropped, a per-call limit read as "no rate limit" in the file the contract diff judges.
  test('a per-call rate limit publishes its window, never a fixed pair', () => {
    const fact = factFor('throttledSourcesPost');
    expect(fact?.rateLimitPerCall).toEqual({ windowMs: 30_000 });
    expect('rateLimit' in (fact ?? {})).toBe(false);
  });

  test('rateLimit, mcp.description and mutator are written only when declared', () => {
    const declared = factFor('publishSourcesPost');
    expect(declared?.rateLimit).toEqual({ limit: 1000, windowMs: 60_000 });
    expect(declared?.mcp).toEqual({ expose: true, description: 'publish a draft post' });
    expect('mutator' in (declared ?? {})).toBe(false);

    const bare = factFor('archiveSourcesPost');
    expect('rateLimit' in (bare ?? {})).toBe(false);
    expect('rateLimitPerCall' in (bare ?? {})).toBe(false);
    expect('rateLimitPerCall' in (declared ?? {})).toBe(false);
    expect('meter' in (bare ?? {})).toBe(false);
    // Nothing declared an `mcp` block, and the descriptor answers `expose: false` — projected
    // as the fact it is, with no description key beside it.
    expect(bare?.mcp).toEqual({ expose: false });
    expect('description' in (bare?.mcp ?? {})).toBe(false);
    // A mutator IS an action, and its descriptor's `kind` is still `'action'` — the flag is the
    // only thing downstream has to go on, and the manifest's mutator count reads zero without it.
    expect(bare?.mutator).toBe(true);
  });
});

describe('the query and job projections', () => {
  test('a query carries its label, permissions, liveness and cache tags', () => {
    const fact = frameworkSources({ app: APP }).queries?.[0];
    expect(fact?.policy).toBe('post:read');
    expect(fact?.permissions).toEqual(['post:read']);
    expect(fact?.live).toBe(true);
    // `tags` on the descriptor, `cacheTags` in the manifest.
    expect(fact?.cacheTags).toEqual(['feed']);
  });

  // `s1-t4 #11`: the README promised a query's input schema and the projection never wrote one, so
  // `diffQueries`' input compare could not fire on a real manifest — narrowing a query's input
  // reached every client with the contract gate green. The schema is the one OpenAPI publishes.
  test('a query publishes its input schema, the projection actions and jobs already use', () => {
    const fact = frameworkSources({ app: APP }).queries?.[0];
    const published: unknown = fact?.input;
    expect(published).toEqual(jsonSchemaOf(t.object({ limit: t.number.default(10) })));
  });

  // The half `@ultimat3/cli` reads at generation time: tier 5 cannot import query's runtime, so
  // if the projection drops this the emitter has no live-query set at all and #357 stays open.
  test('a live query publishes the relations it declared, and only when it declared some', () => {
    const facts = frameworkSources({ app: APP }).queries ?? [];
    const declared = facts.find((f) => f.name === 'subscribedSourcesPosts');
    const silent = facts.find((f) => f.name === 'recentSourcesPosts');

    expect(declared?.subscribes).toEqual(['sources_test_posts']);
    // Absent, never `[]`: a key on every plain read would be bytes for no fact, and the emitter
    // reads absence as "this read asks for no table".
    expect(silent).not.toHaveProperty('subscribes');
  });

  test('a channel carries its params, catch-up read, policy label and flattened permissions', () => {
    expect(frameworkSources({ app: APP }).channels).toEqual([
      {
        name: 'sources-feed',
        params: ['orgId'],
        catchUp: 'recentSourcesPosts',
        records: [],
        events: true,
        policy: expect.stringContaining('post:read'),
        permissions: ['org:administer', 'post:read'],
        policyTree: { and: ['post:read', 'org:administer'] },
      },
    ]);
  });

  test('a job carries its queue and retry policy, and no steps', () => {
    const fact = frameworkSources({ app: APP }).jobs?.[0];
    expect(fact?.queue).toBe('critical');
    expect(fact?.retry).toEqual({ attempts: 5, backoff: 'exponential' });
    expect(fact?.input).toMatchObject({ type: 'object' });
    // Empty BY CONSTRUCTION, not dropped: a step name is chosen inside `run()`, so no static
    // reader can know it.
    expect(fact?.steps).toEqual([]);
  });

  test('a job row carries its cap — keyed and limit — and a job with none carries no key', () => {
    const input = t.object({ accountId: t.string });
    const base = {
      input,
      tenant: 'none',
      retry: { attempts: 1 },
      run: () => Promise.resolve(),
    } as const;
    job({
      ...base,
      name: 'sourcesKeyed',
      idempotencyKey: ({ accountId }) => `keyed:${accountId}`,
      concurrency: { key: ({ accountId }) => accountId, limit: 2, whenBusy: 'fail' },
    });
    job({
      ...base,
      name: 'sourcesPlain',
      idempotencyKey: () => 'plain',
      concurrency: 4,
      onSettled: () => Promise.resolve(),
    });
    job({ ...base, name: 'sourcesUncapped', idempotencyKey: () => 'uncapped' });

    const rows = frameworkSources({ app: APP }).jobs ?? [];
    const row = (name: string) => rows.find((entry) => entry.name === name);

    expect(row('sourcesKeyed')?.concurrency).toEqual({ limit: 2, keyed: true, whenBusy: 'fail' });
    expect(row('sourcesPlain')?.concurrency).toEqual({ limit: 4, keyed: false, whenBusy: null });
    // Absent, not null: the committed manifest of an app with no capped job does not move.
    expect(Object.keys(row('sourcesUncapped') ?? {})).not.toContain('concurrency');
    // `onSettled` on the row of the job that declares it, and on no other.
    expect(row('sourcesPlain')?.onSettled).toBe(true);
    expect(Object.keys(row('sourcesKeyed') ?? {})).not.toContain('onSettled');
  });
});
