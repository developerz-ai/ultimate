import { describe, expect, test } from 'bun:test';
import { slugify } from './generate';

describe('unit · slugify', () => {
  test('lowercases, joins runs with one underscore and trims the ends', () => {
    expect(slugify('Add Users  Table!')).toBe('add_users_table');
    expect(slugify('__a--b__')).toBe('a_b');
    expect(slugify('***')).toBe('');
  });

  test('a long hostile name is cheap', () => {
    const started = performance.now();
    slugify(`${'_'.repeat(200_000)}a${'!_'.repeat(100_000)}`);
    expect(performance.now() - started).toBeLessThan(500);
  });
});
