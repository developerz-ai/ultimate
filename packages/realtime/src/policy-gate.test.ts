// The regression fence for the row gate. The row a subscriber is being judged on reaches the
// predicate as `args.row` — the same field an HTTP or job rule reads — and is no longer nested
// inside `args.input`. A denied row is still dropped rather than raised.

import { describe, expect, test } from 'bun:test';
import {
  type Actor,
  ctxOf,
  memoryErrorReporter,
  resetErrorReporting,
  UltimateError,
  userActor,
  uuidV7,
} from '@ultimat3/core';
import { installErrorReporter } from '@ultimat3/core/adapter';
import { isRow, type LiveRow } from './json';
import { authorizeWithPolicy, visibleWithPolicy } from './policy-gate';

/** What the gate hands the policy. Asserting on it is the whole point of this file. */
interface SeenArgs {
  readonly input: unknown;
  readonly actor: unknown;
  readonly row: unknown;
}

const ALLOWED = { allowed: true } as const;
const DENIED = { allowed: false, reason: 'row:read denied', code: 'X_FORBIDDEN' } as const;

/**
 * A structural stand-in for a `Policy`. Realtime reaches authz only through `@ultimat3/query`'s
 * `guard`, so this records the args rather than importing the policy package and opening the
 * second seam this file exists to prevent.
 */
function spyPolicy(seen: SeenArgs[], decide: (args: SeenArgs) => boolean) {
  return {
    kind: 'permission' as const,
    label: 'row:read',
    permissions: [],
    children: [],
    run(args: SeenArgs) {
      seen.push(args);
      return decide(args) ? ALLOWED : DENIED;
    },
  };
}

const options = () => ({ query: 'posts.feed', ctx: ctxOf() });
const row: LiveRow = { id: 'row-42', authorId: 'owner' };
const input = { orgId: 'org-1' };

describe('visibleWithPolicy', () => {
  test('hands the predicate the row as a first-class field', async () => {
    const seen: SeenArgs[] = [];
    const visible = visibleWithPolicy(
      spyPolicy(seen, () => true),
      options(),
    );

    await expect(visible({ actor: null, row, input })).resolves.toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.row).toEqual(row);
    expect(seen[0]?.input).toEqual(input);
  });

  test('a rule written as ({ row }) => row.id decides the row it was given', async () => {
    const seen: SeenArgs[] = [];
    const isRow42 = (args: SeenArgs): boolean => isRow(args.row) && args.row.id === 'row-42';
    const visible = visibleWithPolicy(spyPolicy(seen, isRow42), options());

    await expect(visible({ actor: null, row, input })).resolves.toBe(true);
    await expect(visible({ actor: null, row: { id: 'row-7' }, input })).resolves.toBe(false);
  });

  test('a rule reading the old `input.row` no longer sees the row', async () => {
    const seen: SeenArgs[] = [];
    // This predicate passed before the shapes were unified, because the gate nested the row
    // inside the policy input. It must not pass now: `input` carries the query input only.
    const readsOldShape = (args: SeenArgs): boolean =>
      typeof args.input === 'object' && args.input !== null && 'row' in args.input;
    const visible = visibleWithPolicy(spyPolicy(seen, readsOldShape), options());

    await expect(visible({ actor: null, row, input })).resolves.toBe(false);
    expect(seen[0]?.input).not.toHaveProperty('row');
    expect(seen[0]?.input).not.toHaveProperty('input');
  });

  test('a denied row is dropped, never raised to the caller', async () => {
    const visible = visibleWithPolicy(
      spyPolicy([], () => false),
      options(),
    );
    await expect(visible({ actor: null, row, input })).resolves.toBe(false);
  });

  test('a row the rule throws on is not admitted, and the error is reported once', async () => {
    // A rule is pure, so what it throws on is that row: every subscriber to a list with it in would
    // be refused. Never in silence: a bare `catch { return false }` is an outage read as a denial.
    const reporter = memoryErrorReporter();
    installErrorReporter(reporter);
    // Once per process and query, so a name no other run has used.
    const name = `posts.${uuidV7()}`;
    const visible = visibleWithPolicy(
      {
        kind: 'permission' as const,
        label: 'row:read',
        permissions: [],
        children: [],
        run: (args: SeenArgs) => {
          // Throws on 'row-42' as an app's own rule does: that row has no `author`.
          if (isRow(args.row) && args.row.id !== 'row-7')
            Reflect.ownKeys(args.row['author'] as object);
          return ALLOWED;
        },
      },
      { ...options(), query: name },
    );

    await expect(visible({ actor: null, row, input })).resolves.toBe(false);
    await expect(visible({ actor: null, row, input })).resolves.toBe(false);
    await expect(visible({ actor: null, row: { id: 'row-7' }, input })).resolves.toBe(true);
    expect(reporter.events.map((event) => [event.source, event.scope.operation])).toEqual([
      ['realtime', `query.${name}`],
    ]);
    resetErrorReporting();
  });
});

describe('authorizeWithPolicy', () => {
  test('says "no row here" with null rather than leaving the field absent', async () => {
    const seen: SeenArgs[] = [];
    const authorize = authorizeWithPolicy(
      spyPolicy(seen, () => true),
      options(),
    );

    await authorize({ actor: null, input });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.row).toBeNull();
    expect(seen[0]?.input).toEqual(input);
  });

  test('a denied subscribe throws — the socket must not open', async () => {
    const authorize = authorizeWithPolicy(
      spyPolicy([], () => false),
      options(),
    );
    await expect(authorize({ actor: null, input })).rejects.toThrow(/row:read denied/);
  });
});

describe('a scope the live window cannot serve', () => {
  const tree = [{ or: [{ column: 'authorId', op: 'eq' as const, value: 'u-1' }] }];
  const member = userActor({ id: 'u-1' });
  const admin = userActor({ id: 'u-2', roles: ['admin'] });
  const scopedPolicy = () => ({
    ...spyPolicy([], () => true),
    scope: (actor: Actor | null) => (actor?.roles.includes('admin') === true ? [] : tree),
  });

  test('admits no row, so an actor that changes under an open subscription is served none', async () => {
    const visible = visibleWithPolicy(scopedPolicy(), options());
    await expect(visible({ actor: member, row, input })).resolves.toBe(false);
    await expect(visible({ actor: null, row, input })).resolves.toBe(false);
    await expect(visible({ actor: admin, row, input })).resolves.toBe(true);
  });

  test('a gate with no relation compares by what the values are, and still asks the scope', async () => {
    const own = {
      ...spyPolicy([], () => true),
      scope: (actor: Actor | null) => [{ column: 'authorId', op: 'eq' as const, value: actor?.id }],
    };
    const visible = visibleWithPolicy(own, options());
    await expect(visible({ actor: member, row: { ...row, authorId: 'u-1' }, input })).resolves.toBe(
      true,
    );
    await expect(visible({ actor: member, row, input })).resolves.toBe(false);
    await expect(visible({ actor: null, row, input })).resolves.toBe(false);
  });

  test('a scope that throws is a failure, not a denial', async () => {
    const visible = visibleWithPolicy(
      {
        ...spyPolicy([], () => true),
        scope: () => {
          throw new UltimateError({
            code: 'X_DB_UNAVAILABLE',
            cause: 'the graph did not load',
            fix: 'x doctor --json',
          });
        },
      },
      options(),
    );
    await expect(visible({ actor: member, row, input })).rejects.toThrow('the graph did not load');
  });
});
