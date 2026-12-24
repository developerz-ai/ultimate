// A `fix:` that says "read the row again" is pasted, so it is RUN here exactly as printed, against
// the handle an app holds. `db.<entity>.findById(id)` shipped in three of these and is a TypeError
// on that handle; `where({ id: ids })` shipped in the fourth and answers no row and no error.

import { afterAll, describe, expect, test } from 'bun:test';
import { UltimateError } from '@ultimat3/core';
import { enumerated, integer, text, timestamp, uuid } from './columns';
import { database, memoryDriver } from './database';
import { entity } from './entity';
import { stateConflict } from './feature-errors';
import { clearRegistry } from './registry';
import { searchDocumentOf } from './search-index';
import { searchVersionOf } from './search-index-version';
import { entityStale, entityStaleBatch } from './version-lock-errors';

const rr_notes = entity('rr_notes', {
  columns: {
    id: uuid().primaryKey(),
    title: text({ max: 40 }).searchable(),
    status: enumerated(['open', 'done'])
      .transitions({ open: ['done'], done: [] })
      .default('open'),
    lockVersion: integer().default(0),
    updatedAt: timestamp().defaultNow().onUpdateNow(),
  },
  version: 'lockVersion',
});

afterAll(() => {
  clearRegistry();
});

const ID = '00000000-0000-7000-8000-000000000201';
const OTHER = '00000000-0000-7000-8000-000000000202';

const seeded = async () => {
  const db = database({ rr_notes }, { driver: memoryDriver() });
  await db.rr_notes.insertAll([
    { id: ID, title: 'first' },
    { id: OTHER, title: 'second' },
  ]);
  return db;
};

/** The printed line without its `const … =` and its trailing comment, evaluated as an app would. */
const run = async (error: UltimateError): Promise<unknown> => {
  const line = (error.fix ?? '').split('   #')[0]?.replace(/^const \w+ = /, '') ?? '';
  const paste = new Function(
    'db',
    'id',
    'ids',
    'rr_notes',
    'searchDocumentOf',
    `return (async () => (${line}))();`,
  );
  return await paste(await seeded(), ID, [ID, OTHER], rr_notes, searchDocumentOf);
};

describe('a re-read fix runs as printed', () => {
  test('X_ENTITY_STALE for one row', async () => {
    const row = await run(entityStale('rr_notes', 'lockVersion', ID, 0, 1));
    expect(row).toMatchObject({ id: ID, title: 'first' });
  });

  test('X_ENTITY_STALE for a batch reads every row it named', async () => {
    const rows = await run(entityStaleBatch('rr_notes', 'lockVersion', 1, 2));
    expect((rows as readonly { id: string }[]).map((row) => row.id).sort()).toEqual([ID, OTHER]);
  });

  test('a search document built from a row with no version', async () => {
    let refused: unknown;
    try {
      searchVersionOf(rr_notes, { id: ID, title: 'first' } as never);
    } catch (error) {
      refused = error;
    }
    if (!(refused instanceof UltimateError)) return expect.unreachable('a version was answered');
    expect(await run(refused)).toMatchObject({ id: ID, entity: 'rr_notes' });
  });

  test('X_STATE_CONFLICT', async () => {
    const row = await run(stateConflict('rr_notes', 'status', ID, 'id', 'open', 'done'));
    expect(row).toMatchObject({ id: ID, title: 'first' });
  });
});
