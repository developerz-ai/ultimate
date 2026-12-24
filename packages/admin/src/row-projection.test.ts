// The projection every exit shares: one row, the names it masks, and a refusal about one of them.
// `row-egress.test.ts` proves the exits use it; an action's answer is `answer-projection.test.ts`.

import { afterAll, describe, expect, test } from 'bun:test';
import { clearRegistry, entity, integer, text, uuid } from '@ultimat3/entity';
import { adminResource } from './resource';
import { maskedFieldsOf, shownIssues, shownRow } from './row-projection';

const people = entity('rp_people', {
  columns: {
    id: uuid().primaryKey(),
    name: text({ max: 80 }),
    ssn: text({ max: 20 }).nullable(),
    status: text({ max: 20 }),
    level: integer().nullable(),
    vault: text({ max: 20 }).sealed().nullable(),
  },
});
afterAll(clearRegistry);

const marked = adminResource(people, {
  fields: { ssn: { sensitive: true }, status: { hidden: true }, level: { hidden: true } },
});
const open = adminResource(people);
const row = { id: 'p1', name: 'Ann', ssn: 'S', status: 'T', level: 3, vault: 'V' };

describe('unit · shownRow', () => {
  test('keeps the resource’s own fields: no hidden, sealed or undeclared property', () => {
    expect(shownRow(marked, { ...row, derived: 'D' })).toEqual({
      id: 'p1',
      name: 'Ann',
      ssn: '[redacted]',
    });
  });

  test('a sensitive column says nothing of whether it is set', () => {
    expect(shownRow(marked, { ...row, ssn: null })['ssn']).toBe('[redacted]');
  });

  test('the key is the row’s address, so it stays when the column is hidden', () => {
    const keyless = adminResource(people, { fields: { id: { hidden: true } } });
    expect(shownRow(keyless, row)['id']).toBe('p1');
  });

  test('every column is masked but the ones a screen shows', () => {
    expect([...maskedFieldsOf(marked)].sort()).toEqual(['level', 'ssn', 'status', 'vault']);
    expect([...maskedFieldsOf(open)]).toEqual(['vault']);
  });
});

describe('unit · shownIssues', () => {
  test('an issue about a shown column is untouched, one naming a masked column loses its words', () => {
    const issues = [
      { path: 'name', message: 'too long' },
      { path: 'ssn.0', message: 'got "S"' },
      { path: '', message: 'the row' },
    ];
    expect(shownIssues(marked, issues, row).map((issue) => [issue.path, issue.message])).toEqual([
      ['name', 'too long'],
      ['ssn', 'the value this column holds does not pass its own schema'],
      ['', 'the row'],
    ]);
  });

  test('a refusal that names no column is put on the masked column that refuses its value', () => {
    const issues = [{ path: '', message: 'expected a whole number, got "SECRET"' }];
    const shown = shownIssues(marked, issues, { ...row, level: 'SECRET' });
    expect(shown.map((issue) => issue.path)).toEqual(['level']);
    expect(JSON.stringify(shown)).not.toContain('SECRET');
  });
});
