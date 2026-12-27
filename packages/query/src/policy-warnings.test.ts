// Single responsibility: what a read says about a policy it could not apply as written. Each is said
// once, naming the query and the edit, and never by failing a read that other rows still answer.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  ctxOf,
  memoryErrorReporter,
  resetErrorReporting,
  resetInstrumentation,
  subscribe,
  UltimateError,
  userActor,
} from '@ultimat3/core';
import { installErrorReporter } from '@ultimat3/core/adapter';
import type { Policy, ScopeNode } from '@ultimat3/policy';
import { can, or, scoped } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import type { QueryPolicy } from './policy-gate';
import { queryRowAdmitted } from './policy-gate';
import {
  ROW_COLUMN_UNSELECTED,
  ROW_RULE_THREW,
  ROW_RULE_UNASKED,
  reportRowRuleThrew,
  resetPolicyWarnings,
} from './policy-warnings';
import { query } from './query';
import { runQuery, sourceFor } from './read';
import { registerQuery, resetQueries } from './registry';
import { RowTally } from './row-tally';
import type { RowProvider } from './source';
import { from } from './source';

interface Draft {
  readonly id: string;
  readonly ownerId: string;
}

const ROWS: readonly Draft[] = [
  { id: 'd1', ownerId: 'other' },
  { id: 'd2', ownerId: 'me' },
];
const ctx = () =>
  ctxOf({ actor: { ...userActor({ id: 'me', orgId: 'org-a' }), permissions: ['post:read'] } });

const ownOnly = can<unknown, Draft>(
  'post:read',
  ({ actor, row }) => row === null || row.ownerId === actor?.id,
);

const drafts = (policy: Policy<unknown, Draft>, name = 'drafts', live = false) =>
  registerQuery(
    name,
    query({
      input: t.object({}),
      policy,
      live,
      sql: () => from<Draft>('drafts', ROWS).orderBy('id').limit(10),
    }),
  );

const MESSAGES: readonly string[] = [ROW_RULE_UNASKED, ROW_COLUMN_UNSELECTED, ROW_RULE_THREW];
let warned: Readonly<Record<string, unknown>>[] = [];
beforeEach(() => {
  resetQueries();
  resetPolicyWarnings();
  warned = [];
  subscribe('log.record', ({ payload }) => {
    if (MESSAGES.includes(payload.message)) {
      warned.push({ message: payload.message, ...payload.fields });
    }
  });
});
afterEach(() => resetInstrumentation());

const idsOf = (rows: readonly unknown[]): readonly string[] =>
  rows.map((row) => (row as { readonly id: string }).id);

describe('a row rule on a read that hands it no row', () => {
  test('is said once per query, not per request, with the edit to make', async () => {
    const target = drafts(ownOnly);
    for (let call = 0; call < 3; call += 1) {
      expect((await runQuery(target, {}, { ctx: ctx() })).length).toBe(2);
    }
    await runQuery(drafts(ownOnly, 'otherDrafts'), {}, { ctx: ctx() });

    expect(warned.map((each) => each['query'])).toEqual(['drafts', 'otherDrafts']);
    expect(warned[0]).toMatchObject({ rule: 'post:read' });
    expect(String(warned[0]?.['cause'])).toContain('query "drafts"');
    expect(String(warned[0]?.['fix'])).toStartWith(
      "policy: scoped(rule, (actor) => actorHas(actor, '<permission>') ? [] : [{",
    );
  });

  test('gives every row to whom the rule gives every row', async () => {
    await runQuery(drafts(or(ownOnly, can<unknown, Draft>('post:admin'))), {}, { ctx: ctx() });
    expect(String(warned[0]?.['fix'])).toStartWith(
      'policy: scoped(rule, (actor) => actorHas(actor, "post:admin") ? [] : [{',
    );
  });

  test('is not said of a live read or a scoped rule: both ask it per row', async () => {
    await runQuery(drafts(ownOnly, 'liveDrafts', true), {}, { ctx: ctx() });
    await runQuery(
      drafts(
        scoped(ownOnly, () => []),
        'scopedDrafts',
      ),
      {},
      { ctx: ctx() },
    );
    expect(warned).toEqual([]);
  });

  test('is not said of a rule that decides without the row', async () => {
    const inOrg = can<unknown, Draft>('post:read', ({ actor }) => actor?.orgId === 'org-a');
    await runQuery(drafts(inOrg), {}, { ctx: ctx() });
    expect(warned).toEqual([]);
  });

  test.each([
    ['', ownOnly],
    [', scoped or not', scoped(ownOnly, () => [])],
  ])('is said of a download, whose rule has no row to be asked about%s', async (_, policy) => {
    const file = registerQuery(
      'draftFile',
      query({
        input: t.object({}),
        policy,
        download: {
          handle: async () => ({
            body: new Uint8Array([1]),
            contentType: 'application/octet-stream',
            filename: 'd.bin',
          }),
        },
      }),
    );
    await file({}, { ctx: ctx() });
    expect(warned.map((each) => each['query'])).toEqual(['draftFile']);
    expect(String(warned[0]?.['fix'])).not.toContain('scoped(');
  });
});

describe('a scope with a hop over a provider that never looks at it', () => {
  const friends = scoped(can<unknown, Draft>('post:read'), (actor): readonly ScopeNode<Draft>[] => [
    {
      via: { column: 'ownerId', entity: 'friends', target: 'friendId' },
      where: [{ column: 'userId', op: 'eq', value: actor?.id }],
    },
  ]);
  const over = (name: string, provider: RowProvider<Draft>) =>
    registerQuery(
      name,
      query({
        input: t.object({}),
        policy: friends,
        sql: () => from<Draft>('drafts', provider).orderBy('id').limit(10),
      }),
    );

  test('fails the read on every surface, with the call that applies it', async () => {
    const target = over('friendDrafts', () => ROWS);
    const asked = ctx();
    const refused = [
      runQuery(target, {}, { ctx: asked }),
      runQuery(target, {}, { ctx: asked, surface: 'http' }),
      target.page({}, { first: 1, ctx: asked }),
      sourceFor(target, {}, { ctx: asked }).then((source) => source.execute()),
      // An empty answer says no more than a full one: nobody asked the hop.
      runQuery(
        over('none', () => []),
        {},
        { ctx: asked },
      ),
    ];
    for (const read of refused) {
      const error = await read.then(
        () => expect.unreachable('rows that nobody narrowed'),
        (met: unknown) => met,
      );
      expect(error).toBeUltimateError('X_QUERY_SCOPE_UNCOMPOSABLE');
      expect((error as { readonly fix: string }).fix).toContain('.andWhereNode(node)');
    }
  });

  test('is served by a provider that reads the nodes, late or through a copy', async () => {
    const applied = over('applied', async (window) => {
      await Promise.resolve();
      return (window.nodes ?? []).some((node) => 'via' in node) ? ROWS.slice(1) : ROWS;
    });
    expect(idsOf(await runQuery(applied, {}, { ctx: ctx() }))).toEqual(['d2']);
    await runQuery(
      over('copied', (window) => ({ ...window }).nodes?.some((node) => 'via' in node) ? ROWS : []),
      {},
      { ctx: ctx() },
    );
    expect(warned).toEqual([]);
  });

  test('nor of an or group with no hop: the builder applies that one itself', async () => {
    const group = scoped(can<unknown, Draft>('post:read'), (actor): readonly ScopeNode<Draft>[] => [
      { or: [{ column: 'ownerId', op: 'eq', value: actor?.id }] },
    ]);
    const target = registerQuery(
      'mine',
      query({
        input: t.object({}),
        policy: group,
        sql: () =>
          from<Draft>('drafts', () => ROWS)
            .orderBy('id')
            .limit(10),
      }),
    );
    expect(idsOf(await runQuery(target, {}, { ctx: ctx() }))).toEqual(['d2']);
    expect(warned).toEqual([]);
  });
});

describe('a rule that reads a column the rows do not carry', () => {
  interface Note extends Draft {
    readonly hidden?: boolean;
    readonly pinned?: boolean;
  }
  const visibleOnly = can<unknown, Note>(
    'post:read',
    ({ row }) => row === null || (row.hidden !== true && row.pinned !== false),
  );
  const notes = (
    name: string,
    rows: readonly Note[],
    policy: Policy<unknown, Note> = visibleOnly,
  ) =>
    registerQuery(
      name,
      query({
        input: t.object({}),
        live: true,
        policy,
        sql: () => from<Note>('drafts', rows).orderBy('id').limit(10),
      }),
    );

  test('is said once per query and column, and the rows are what they were', async () => {
    const target = notes('notes', ROWS);
    for (let call = 0; call < 2; call += 1) {
      expect(idsOf(await runQuery(target, {}, { ctx: ctx() }))).toEqual(['d1', 'd2']);
    }
    await runQuery(notes('otherNotes', ROWS), {}, { ctx: ctx() });
    expect(warned.map((each) => [each['message'], each['query'], each['column']])).toEqual([
      [ROW_COLUMN_UNSELECTED, 'notes', 'hidden'],
      [ROW_COLUMN_UNSELECTED, 'notes', 'pinned'],
      [ROW_COLUMN_UNSELECTED, 'otherNotes', 'hidden'],
      [ROW_COLUMN_UNSELECTED, 'otherNotes', 'pinned'],
    ]);
    expect(String(warned[0]?.['cause'])).toContain('row.hidden');
    expect(String(warned[0]?.['fix'])).toContain('"hidden": true');
  });

  test('is said of a row the live socket asks about too: that gate asks the same question', () => {
    const subject = { actor: ctx().actor, input: {}, ctx: ctx(), query: 'liveNotes' };
    const tally = new RowTally();
    for (const row of ROWS) {
      const asked = { ...subject, row };
      expect(queryRowAdmitted(visibleOnly as QueryPolicy, asked, 'live', tally)).toBe(true);
    }
    expect(warned.map((each) => [each['query'], each['column']])).toEqual([
      ['liveNotes', 'hidden'],
      ['liveNotes', 'pinned'],
    ]);
  });

  test('is said a bounded number of times where the rule computes the name, and still of others', async () => {
    const byRow = can<unknown, Note>(
      'post:read',
      ({ row }) => row === null || (row as unknown as Record<string, unknown>)[row.id] !== true,
    );
    // The first row of a read is the one looked at, so each read begins with another.
    let first = 0;
    const target = registerQuery(
      'computed',
      query({
        input: t.object({}),
        live: true,
        policy: byRow,
        sql: () => from<Note>('drafts', [{ id: `n${first}`, ownerId: 'x' }]).limit(10),
      }),
    );
    for (; first < 25; first += 1) {
      expect(await runQuery(target, {}, { ctx: ctx() })).toHaveLength(1);
    }
    expect(warned).toHaveLength(20);
    warned = [];
    await runQuery(notes('afterwards', ROWS), {}, { ctx: ctx() });
    expect(warned.map((each) => each['column'])).toEqual(['hidden', 'pinned']);
  });

  test('a rule that copies the whole row is asked with the row itself', async () => {
    const cloning = can<unknown, Note>(
      'post:read',
      ({ row }) => row === null || structuredClone(row).id === 'd1',
    );
    expect(idsOf(await runQuery(notes('cloned', ROWS, cloning), {}, { ctx: ctx() }))).toEqual([
      'd1',
    ]);
    expect(warned).toEqual([]);
  });

  test('is not said of a column that is there, whatever it holds, or of a rule that asks first', async () => {
    const selected: readonly Note[] = [{ id: 'd1', ownerId: 'x', hidden: true, pinned: true }];
    expect(await runQuery(notes('selected', selected), {}, { ctx: ctx() })).toEqual([]);
    const asksFirst = can<unknown, Note>(
      'post:read',
      ({ row }) => row === null || !('hidden' in row),
    );
    await runQuery(notes('asking', ROWS, asksFirst), {}, { ctx: ctx() });
    expect(warned).toEqual([]);
  });
});

describe('a row on which the rule throws', () => {
  interface Post {
    readonly id: string;
    readonly author: { readonly id: string } | null;
  }
  const POSTS: readonly Post[] = [
    { id: 'p1', author: { id: 'me' } },
    { id: 'p2', author: null },
    { id: 'p3', author: { id: 'me' } },
  ];
  const byAuthor = can<unknown, Post>(
    'post:read',
    // The rule of an app that never met a post whose author is gone.
    ({ actor, row }) => row === null || (row as { author: { id: string } }).author.id === actor?.id,
  );
  const posts = (policy: Policy<unknown, Post>) =>
    registerQuery(
      'posts',
      query({
        input: t.object({}),
        live: true,
        policy,
        sql: () => from<Post>('posts', POSTS).orderBy('id').limit(10),
      }),
    );
  const reporter = memoryErrorReporter();
  beforeEach(() => {
    reporter.reset();
    installErrorReporter(reporter);
  });
  afterEach(() => resetErrorReporting());

  test('is left out, the others are served, and the error is reported once', async () => {
    const target = posts(byAuthor);
    for (let call = 0; call < 3; call += 1) {
      expect(idsOf(await runQuery(target, {}, { ctx: ctx() }))).toEqual(['p1', 'p3']);
    }
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatchObject({ message: ROW_RULE_THREW, query: 'posts', row: 'p2' });
    expect(reporter.events.map((event) => event.scope.operation)).toEqual(['query.posts']);
  });

  test('whatever it throws: a coded error leaves that row out too', async () => {
    const target = posts(
      can<unknown, Post>('post:read', ({ row }) => {
        if (row === null || row.author !== null) return true;
        throw new UltimateError({
          code: 'X_CURRENCY_MISMATCH',
          cause: 'EUR and USD',
          fix: 'x doctor --json',
        });
      }),
    );
    expect(idsOf(await runQuery(target, {}, { ctx: ctx() }))).toEqual(['p1', 'p3']);
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatchObject({ message: ROW_RULE_THREW, code: 'X_CURRENCY_MISMATCH' });
    expect(reporter.events).toHaveLength(1);
  });

  test('is said again while it goes on, with how many were left out since', () => {
    const met = { row: { id: 'p2' }, error: new TypeError('no author'), surface: 'http' } as const;
    const minutes = (at: number): number => at * 60_000;
    for (const at of [0, 1, 5, 9]) reportRowRuleThrew('posts', 'post:read', met, minutes(at));
    expect(warned.map((line) => line['rows'])).toEqual([1]);
    reportRowRuleThrew('posts', 'post:read', met, minutes(10));
    reportRowRuleThrew('posts', 'post:read', met, minutes(11));
    expect(warned.map((line) => line['rows'])).toEqual([1, 4]);
    expect(reporter.events).toHaveLength(2);
    // Another class of error is another line, and counts for itself.
    reportRowRuleThrew('posts', 'post:read', { ...met, error: new RangeError('x') }, minutes(11));
    expect(warned.map((line) => line['rows'])).toEqual([1, 4, 1]);
  });

  test('a row whose id cannot be read is said without it, and the error is the rule’s own', () => {
    // Computed, from an author this row has not.
    const { author } = { author: undefined } as unknown as {
      readonly author: { readonly id: string };
    };
    const row = {
      get id(): string {
        return author.id;
      },
    };
    const error = new TypeError('row.author is null');
    reportRowRuleThrew('posts', 'post:read', { row, error, surface: 'http' }, 0);
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatchObject({ rows: 1 });
    expect(warned[0]).not.toHaveProperty('row');
    expect(reporter.events[0]?.error).toBe(error);
  });

  test('an error that throws when it is asked for its name is reported as one with none', () => {
    const throwing = Object.defineProperty(new TypeError('x'), 'name', {
      get: () => Reflect.get(Object(undefined), 'of').name,
    });
    // Of one kind with an error whose name is no text, so it is one line.
    for (const error of [throwing, Object.assign(new TypeError('x'), { name: {} })]) {
      reportRowRuleThrew('posts', 'post:read', { row: { id: 'p2' }, error, surface: 'http' }, 0);
    }
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatchObject({ message: ROW_RULE_THREW, row: 'p2' });
  });

  test('the report says where the rule was asked', () => {
    for (const surface of ['http', 'mcp', 'server', 'live'] as const) {
      const met = { row: {}, error: new TypeError(`no author on ${surface}`), surface };
      reportRowRuleThrew(`on-${surface}`, 'post:read', met, 0);
    }
    expect(warned.map((line) => line['surface'])).toEqual(['http', 'mcp', 'server', 'live']);
    const said = reporter.events.map(({ source, scope }) => [source, scope.extra?.['surface']]);
    // A tool call is a request; a call on the server is none.
    expect(said.map(String)).toEqual(['http,http', 'http,mcp', 'process,server', 'realtime,live']);
  });

  test('more kinds than are told apart are said all the same, counted as one', () => {
    const minute = (at: number, kinds: readonly number[]): void => {
      for (const kind of kinds) {
        const error = Object.assign(new TypeError('x'), { name: `Kind${String(kind)}` });
        const met = { row: { id: 'p2' }, error, surface: 'http' } as const;
        reportRowRuleThrew('posts', 'post:read', met, at * 60_000);
      }
    };
    const all = Array.from({ length: 500 }, (_, kind) => kind);
    minute(0, all);
    expect(warned).toHaveLength(21);
    expect(warned.at(-1)).toMatchObject({ rows: 1 });
    // The rest of them, and the one that is met now.
    minute(10, all.slice(-1));
    expect(warned.map((line) => line['rows']).slice(20)).toEqual([1, 480]);
    expect(reporter.events).toHaveLength(22);
  });

  test('an error with no row in hand is still the caller’s: nothing was decided', async () => {
    const target = posts(
      can<unknown, Post>('post:read', () => {
        throw new UltimateError({
          code: 'X_DB_UNAVAILABLE',
          cause: 'the graph did not load',
          fix: 'x doctor --json',
        });
      }),
    );
    await expect(runQuery(target, {}, { ctx: ctx() })).rejects.toBeUltimateError(
      'X_DB_UNAVAILABLE',
    );
  });

  test('a message that names the row is one report a query, and hides no other line', async () => {
    const naming = can<unknown, Post>('post:read', ({ row }) => {
      if (row === null || row.author !== null) return true;
      throw new UltimateError({
        code: 'X_VALIDATION_FAILED',
        cause: `no author on ${row.id}`,
        fix: 'x doctor --json',
      });
    });
    const orphans: readonly Post[] = [
      ...Array.from({ length: 900 }, (_, at) => ({ id: `o${at}`, author: null })),
      ...Array.from({ length: 900 }, (_, at) => ({ id: `p${at}`, author: { id: 'me' } })),
    ];
    const over = (name: string, policy: Policy<unknown, Post>, rows: readonly Post[]) =>
      registerQuery(
        name,
        query({
          input: t.object({}),
          live: true,
          policy,
          sql: () => from<Post>('posts', rows).orderBy('id').limit(2_000),
        }),
      );
    const served = await runQuery(over('orphans', naming, orphans), {}, { ctx: ctx() });
    expect(served).toHaveLength(900);
    expect(reporter.events).toHaveLength(1);
    await runQuery(over('other', byAuthor, POSTS), {}, { ctx: ctx() });
    expect(warned.map((each) => each['query'])).toEqual(['orphans', 'other']);
    expect(reporter.events).toHaveLength(2);
  });
});
