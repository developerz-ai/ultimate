// One entity, spelled the ways an app's formatter and its author can spell it. The reader answers
// the declaration, so every spelling answers alike; what it cannot read whole it says, since the
// caller's other choice is a column the table does not have.

import { describe, expect, test } from 'bun:test';
import { entitiesIn, tableIn } from './entity-source';

const SPELLINGS: Readonly<Record<string, string>> = {
  'two spaces, single quotes': `export const invoice = entity('invoices', {
  tenant: 'orgId',
  columns: {
    id: uuid().primaryKey(),
    number: text({ max: 200 }),
    due: date().nullable(),
  },
});`,
  'tabs, double quotes': `export const invoice = entity("invoices", {
\ttenant: "orgId",
\tcolumns: {
\t\tid: uuid().primaryKey(),
\t\tnumber: text({ max: 200 }),
\t\tdue: date().nullable(),
\t},
});`,
  'four spaces, no semicolon, no trailing comma': `export const invoice = entity('invoices', {
    tenant: 'orgId',
    columns: {
        id: uuid().primaryKey(),
        number: text({ max: 200 }),
        due: date().nullable()
    }
})`,
  'wrapped calls and chains': `export const invoice = entity(
  'invoices',
  {
    tenant:
      'orgId',
    columns: {
      id: uuid()
        .primaryKey(),
      number: text({
        max: 200,
      }),
      due: date()
        .nullable(),
    },
  },
);`,
  'comments beside, above and between': `// export const old = entity('olds', { columns: { title: text() } });
export const invoice = entity('invoices', {
  tenant: 'orgId', // never 'none'
  columns: {
    id: uuid().primaryKey(), // the key
    /* title: text(), */
    number: text({ max: 200 }), // was .nullable()
    // due, then.
    due: date().nullable(), /* { */
  },
});`,
  'on one line': `export const invoice = entity('invoices', { tenant: 'orgId', columns: { id: uuid().primaryKey(), number: text({ max: 200 }), due: date().nullable() } });`,
};

describe('unit · an entity reads the same however it is spelled', () => {
  for (const [spelling, source] of Object.entries(SPELLINGS)) {
    test(spelling, () => {
      expect(entitiesIn(source)).toEqual([
        {
          binding: 'invoice',
          table: 'invoices',
          columns: [
            { name: 'id', builder: 'uuid', nullable: false },
            { name: 'number', builder: 'text', nullable: false },
            { name: 'due', builder: 'date', nullable: true },
          ],
        },
      ]);
    });
  }

  test('a nullable inside a builder’s own arguments is not the column’s', () => {
    const source = 'entity("xs", { columns: { ref: text({ check: other().nullable() }) } })';
    expect(entitiesIn(source)[0]?.columns).toEqual([
      { name: 'ref', builder: 'text', nullable: false },
    ]);
  });

  test('columns that cannot be read whole are none at all, never the ones that could', () => {
    for (const columns of [
      'columns',
      'columns: shared',
      'columns: { ...shared, title: text() }',
      'columns: { title: text(), ...shared }',
      'columns: { id, title: text() }',
      'columns: { title: titleColumn }',
      'columns: { title: text(',
    ]) {
      expect(entitiesIn(`export const x = entity('xs', { ${columns} });`)[0]?.columns).toBe(
        undefined,
      );
    }
  });

  test('a member call is not the declaration, and a table held in a constant is not a name', () => {
    expect(entitiesIn("schema.entity('xs', {})")).toEqual([]);
    expect(tableIn('export const x = entity(TABLE, {});')).toBe(undefined);
    expect(tableIn("entity(TABLE, {}); entity('ys', {});")).toBe('ys');
  });
});
