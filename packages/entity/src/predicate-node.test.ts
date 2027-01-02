// The predicate tree's own refusals and its one-statement shape. The rows every driver answers are
// `@ultimat3/testing`'s conformance (`entity-conformance-tree.ts`); here: what is refused before a
// driver is reached, what a driver refuses that bypassed planning, and the SQL a tree compiles to.

import { afterAll, describe, expect, test } from 'bun:test';
import { isUltimateError } from '@ultimat3/core';
import { recordingClient } from '@ultimat3/db';
import { text, uuid } from './columns';
import { database, memoryDriver } from './database';
import { storeFixture } from './driver-store-fixture';
import { entity } from './entity';
import { postgresDriver } from './pg-driver';
import { MAX_PREDICATE_DEPTH, nodePredicate } from './predicate-node';
import { clearRegistry } from './registry';

const notes = entity('predicate_node_notes', {
  columns: {
    id: uuid().primaryKey(),
    authorId: uuid(),
    kind: text({ max: 10 }),
    secret: text({ max: 40 }).sealed(),
  },
});
const people = entity('predicate_node_people', {
  columns: { id: uuid().primaryKey(), kind: text({ max: 10 }) },
});

afterAll(() => {
  clearRegistry();
});

const codeOf = async (run: () => unknown): Promise<string> => {
  try {
    await run();
    return 'resolved';
  } catch (error) {
    return isUltimateError(error) ? error.code : `uncoded: ${String(error)}`;
  }
};

const NOTE = '00000000-0000-7000-8000-000000000001';
const INVALID = 'X_ENTITY_PREDICATE_NODE_INVALID';
const leaf = { column: 'kind', op: 'eq', value: 'a' } as const;
const nested = (depth: number): unknown => (depth === 0 ? leaf : { or: [nested(depth - 1)] });

describe('andWhereNode — refused before any driver', () => {
  const db = database({ notes, people }, { driver: memoryDriver() });

  test(`a tree ${MAX_PREDICATE_DEPTH} levels deep plans; one level more is refused`, async () => {
    expect(() => nodePredicate('n', nested(MAX_PREDICATE_DEPTH))).not.toThrow();
    expect(await codeOf(() => nodePredicate('n', nested(MAX_PREDICATE_DEPTH + 1)))).toBe(INVALID);
  });

  test('a malformed node or an unknown leaf operator is refused, not read as no rows', async () => {
    expect(await codeOf(() => nodePredicate('n', { or: 'kind' }))).toBe(INVALID);
    expect(await codeOf(() => nodePredicate('n', { via: { column: 'id' }, where: [] }))).toBe(
      INVALID,
    );
    expect(await codeOf(() => nodePredicate('n', { column: 'kind', op: '>', value: 1 }))).toBe(
      'X_ENTITY_OPERATOR_UNKNOWN',
    );
  });

  // Typed as a node of any one shape, a literal of two compiles. One of them was read and the other was not.
  test('a node of two shapes is refused: read as either one alone it answers rows the other keeps out', async () => {
    const via = { via: { column: 'authorId', entity: people.$name, target: 'id' }, where: [leaf] };
    const none = { none: via.via, where: [leaf] };
    for (const both of [
      { ...leaf, or: [leaf] },
      { ...leaf, and: [leaf] },
      { and: [leaf], or: [leaf] },
      { or: [], and: [leaf] },
      { ...via, or: [leaf] },
      { ...via, none: via.via },
      { ...none, ...leaf },
      // The half of a hop, and the halves of a leaf: each was dropped as quietly.
      { ...leaf, where: [leaf] },
      { or: [leaf], where: [leaf] },
      { or: [leaf], column: 'kind' },
      { and: [leaf], value: 'a' },
    ]) {
      expect({ both, code: await codeOf(() => nodePredicate('n', both)) }).toEqual({
        both,
        code: INVALID,
      });
      // Wherever in the tree it stands.
      expect(await codeOf(() => nodePredicate('n', { or: [leaf, both] }))).toBe(INVALID);
      expect(await codeOf(() => nodePredicate('n', { ...via, where: [both] }))).toBe(INVALID);
    }
    const read = async () => await db.notes.andWhereNode({ ...leaf, or: [leaf] }).all();
    const said = await read().catch((error: unknown) => error);
    expect(isUltimateError(said) ? said.cause : '').toContain('`or` and a condition');
    expect(isUltimateError(said) ? said.fix : '').toContain('andWhereNode({ and: [');
    // One shape beside a key that says nothing is one shape.
    for (const one of [
      { ...leaf, or: undefined },
      { and: [leaf], or: undefined, where: undefined },
    ]) {
      expect(await codeOf(() => nodePredicate('n', one))).toBe('resolved');
    }
  });

  test('a hole in a list of nodes is a node nobody wrote, and is refused as one', async () => {
    const via = { column: 'authorId', entity: people.$name, target: 'id' };
    const hole = new Array<unknown>(1);
    for (const node of [
      { or: hole },
      { and: hole },
      { via, where: hole },
      { none: via, where: hole },
    ]) {
      expect(await codeOf(() => nodePredicate('n', node))).toBe(INVALID);
    }
  });

  test('a leaf on an undeclared column is refused by memory as Postgres refuses it', async () => {
    expect(await codeOf(() => db.notes.andWhere('nope' as 'kind', 'eq', 'a').all())).toBe(
      'X_INVARIANT_VIOLATED',
    );
    const inGroup = { or: [{ column: 'nope', op: 'eq', value: 'a' }] } as never;
    expect(await codeOf(() => db.notes.andWhereNode(inGroup).all())).toBe('X_INVARIANT_VIOLATED');
  });

  test('andWhere cannot name a node op: the tree has one door', async () => {
    const chain = () => db.notes.andWhere('kind', 'or' as never, []).all();
    expect(await codeOf(chain)).toBe('X_ENTITY_OPERATOR_UNKNOWN');
  });

  test('a via naming an unregistered entity, an undeclared or a sealed column is refused', async () => {
    const hop = (entityName: string, column: string, target: string) =>
      db.notes
        .andWhereNode({ via: { column: column as 'id', entity: entityName, target }, where: [] })
        .all();
    expect(await codeOf(() => hop('predicate_node_nobody', 'authorId', 'id'))).toBe(INVALID);
    expect(await codeOf(() => hop('predicate_node_people', 'authorId', 'nope'))).toBe(INVALID);
    // The source's sealing seam answers first, with its own code: a sealed column is no hop key.
    expect(await codeOf(() => hop('predicate_node_people', 'secret', 'id'))).toBe(
      'X_ENTITY_SEALED_PREDICATE',
    );
    const sealedInside = db.people
      .andWhereNode({
        via: { column: 'id', entity: 'predicate_node_notes', target: 'authorId' },
        where: [{ column: 'secret', op: 'eq', value: 'x' }],
      })
      .all();
    expect(await codeOf(() => sealedInside)).toBe(INVALID);
  });

  test('a none hop is screened as a via is, and an undefined inside it is refused', async () => {
    const people = { column: 'authorId', entity: 'predicate_node_people', target: 'id' } as const;
    const none = (hop: object, where: readonly unknown[]) =>
      codeOf(() => db.notes.andWhereNode({ none: hop, where } as never).all());
    expect(await none(people, [])).toBe('resolved');
    expect(await none({ column: 'authorId' }, [])).toBe(INVALID);
    expect(await none({ ...people, entity: 'predicate_node_nobody' }, [])).toBe(INVALID);
    expect(await none({ ...people, target: 'nope' }, [])).toBe(INVALID);
    expect(await none({ ...people, column: 'secret' }, [])).toBe('X_ENTITY_SEALED_PREDICATE');
    // No row matches `= undefined`, so "every note with none" would be every note there is.
    const unset = { column: 'kind', op: 'eq', value: undefined };
    expect(await none(people, [unset])).toBe(INVALID);
    expect(await none(people, [{ or: [leaf, unset] }])).toBe(INVALID);
    expect(await none(people, [{ column: 'kind', op: 'is-null' }])).toBe('resolved');
  });

  test('a hop under a none compares two columns of one kind; a via alone answers as it did', async () => {
    const db = database({ notes, people }, { driver: memoryDriver() });
    await db.notes.insert({ id: NOTE, authorId: NOTE, kind: 'x', secret: 's' });
    const apart = { column: 'kind', entity: 'predicate_node_people', target: 'id' };
    const sameNote = { column: 'id', entity: 'predicate_node_notes', target: 'id' };
    const none = { none: apart, where: [] };
    for (const node of [none, { via: sameNote, where: [none] }, { or: [none] }]) {
      expect(await codeOf(() => db.notes.andWhereNode(node as never).count())).toBe(INVALID);
    }
    const past = { none: sameNote, where: [{ via: apart, where: [] }] };
    expect(await codeOf(() => db.notes.andWhereNode(past as never).count())).toBe(INVALID);
    expect(await db.notes.andWhereNode({ via: apart, where: [] } as never).count()).toBe(0);
    expect(await db.notes.count()).toBe(1);
  });

  test('a none hop into an entity the memory driver was not given is refused, never read as empty', async () => {
    const alone = database({ notes }, { driver: memoryDriver() });
    const toPeople = { column: 'authorId', entity: people.$name, target: 'id' };
    const same = { column: 'id', entity: notes.$name, target: 'id' };
    const none = { none: toPeople, where: [] };
    const past = { none: same, where: [{ via: toPeople, where: [] }] };
    for (const node of [none, { or: [leaf, none] }, { via: same, where: [none] }, past]) {
      const read = async () => await alone.notes.andWhereNode(node as never).count();
      const said = await read().catch((error: unknown) => error);
      expect(isUltimateError(said) ? [said.code, said.fix] : said).toEqual([
        INVALID,
        expect.stringContaining(people.$name),
      ]);
    }
    expect(await alone.notes.andWhereNode({ via: toPeople, where: [] } as never).count()).toBe(0);
  });

  test('a custom store refuses a none hop: no capability answers one, and ignoring it would', async () => {
    const { driver, reads } = storeFixture();
    const store = database({ notes, people }, { driver });
    const hop = { column: 'authorId', entity: 'predicate_node_people', target: 'id' } as const;
    const read = () => store.notes.andWhereNode({ none: hop, where: [] }).all();
    expect(await codeOf(read)).toBe('X_DRIVER_UNSUPPORTED');
    expect(reads).toEqual([]);
  });

  test('a via built by hand, past readPlan, is refused by the driver — never compiled unscoped', async () => {
    const forged = {
      column: 'authorId',
      op: 'via' as const,
      value: { entity: 'predicate_node_people', target: 'id', where: [] },
    };
    // `findMany` plans it, so it is scoped; the matcher and the compiler refuse an unscoped value.
    const { matchesPredicate } = await import('./memory-match');
    expect(await codeOf(() => matchesPredicate(notes, {}, forged))).toBe(INVALID);
    const { conditions } = await import('./pg-sql');
    const plan = { entity: notes.$name, where: [forged], orderBy: [], limit: 1 };
    expect(await codeOf(() => conditions(notes, plan, { includeDeleted: false }))).toBe(INVALID);
  });
});

describe('andWhereNode — one statement on Postgres', () => {
  test('an or group and a via hop compile into the one select, the hop as a subselect', async () => {
    const client = recordingClient();
    const db = database({ notes, people }, { driver: postgresDriver({ client }) });
    await db.notes
      .andWhereNode({
        or: [
          { column: 'kind', op: 'eq', value: 'a' },
          {
            via: { column: 'authorId', entity: 'predicate_node_people', target: 'id' },
            where: [{ column: 'kind', op: 'eq', value: 'staff' }],
          },
        ],
      })
      .all();
    expect(client.statements).toHaveLength(1);
    const [statement] = client.statements;
    expect(statement?.text).toContain(
      '("kind" = $1 or "author_id" in (select "id" from "predicate_node_people" where "kind" = $2))',
    );
    expect(statement?.values.slice(0, 2)).toEqual(['a', 'staff']);
  });

  test('a none hop is one not exists, the target read under a name no column can shadow', async () => {
    const client = recordingClient();
    const db = database({ notes, people }, { driver: postgresDriver({ client }) });
    await db.notes
      .andWhereNode({
        none: { column: 'authorId', entity: 'predicate_node_people', target: 'id' },
        where: [{ column: 'kind', op: 'eq', value: 'staff' }],
      })
      .all();
    expect(client.statements).toHaveLength(1);
    expect(client.statements[0]?.text).toContain(
      'not exists (select 1 from (select "id" as "$hop" from "predicate_node_people" where "kind" = $1) as "hop" where "$hop" = "author_id")',
    );
  });

  test('an empty or is no row in SQL as in memory', async () => {
    const client = recordingClient();
    const db = database({ notes }, { driver: postgresDriver({ client }) });
    await db.notes.andWhereNode({ or: [] }).all();
    expect(client.statements[0]?.text).toContain('1 = 0');
  });
});
