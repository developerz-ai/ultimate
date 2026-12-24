// Every column a view can publish, sampled as the exercise pass samples an input and handed back to
// the view's own parser: a node that states less than its column's `$parse` holds (a `decimal()` is
// a bare string, a `json(schema)` is unknown) drew values the column refused, on every run.

import { describe, expect, test } from 'bun:test';
import { t, validate } from '@ultimat3/schema';
import { arbitrary, sampleGaps, sampleInput } from '@ultimat3/schema/sample';
import {
  type AnyColumn,
  arrayOf,
  bigint,
  boolean,
  date,
  decimal,
  entity,
  enumerated,
  integer,
  json,
  locale,
  money,
  text,
  timestamp,
  tz,
  url,
  uuid,
} from './index';

const SEEDS = 25;
const RUNS = 16;

/** Each column in a table of its own: a column object belongs to one entity. */
const COLUMNS: Readonly<Record<string, () => AnyColumn>> = {
  uuid,
  text,
  text_max: () => text({ max: 5 }),
  url,
  enumerated: () => enumerated(['draft', 'live'] as const),
  tz: () => tz(['Europe/Bucharest', 'UTC']),
  locale: () => locale(['en', 'pt-BR']),
  integer,
  boolean,
  money,
  timestamp,
  date,
  bigint,
  decimal,
  decimal_money_like: () => decimal({ precision: 8, scale: 2 }),
  decimal_no_whole: () => decimal({ precision: 2, scale: 2 }),
  decimal_no_fraction: () => decimal({ precision: 5, scale: 0 }),
  json: () => json(t.object({ seats: t.number.int().min(1), tags: t.array(t.slug, { min: 1 }) })),
  json_any: () => json(t.json()),
  array_date: () => arrayOf(date()),
  array_decimal: () => arrayOf(decimal({ precision: 4, scale: 1 })),
  array_url: () => arrayOf(url()),
};

describe('a view samples values its own columns accept', () => {
  test.each(Object.keys(COLUMNS))('%s: no drawn value is refused', (name) => {
    const column = COLUMNS[name] as () => AnyColumn;
    const table = entity(`view_samples_${name}`, {
      columns: { id: uuid().primaryKey(), value: column(), spare: column().nullable() },
    });
    // Both projections: `$view` parses column by column, `$schema` is the whole row's `$parse`.
    for (const schema of [table.$view(['value', 'spare']), table.$schema]) {
      const refused: unknown[] = [];
      const judge = (label: string, value: unknown): void => {
        const { issues } = validate(schema, value);
        // The seed and the run replay it: `arbitrary(schema, { seed, run })`.
        if (issues !== undefined) refused.push([label, value, issues[0]?.message]);
      };
      judge('minimal', sampleInput(schema));
      for (let seed = 0; seed < SEEDS; seed += 1) {
        for (let run = 0; run < RUNS; run += 1) {
          judge(`seed ${seed} run ${run}`, arbitrary(schema, { seed, run }));
        }
      }
      expect(refused.slice(0, 3)).toEqual([]);
      expect(sampleGaps(schema)).toEqual([]);
    }
  });

  test('a decimal column is drawn at its own corners, not at one value', () => {
    const rates = entity('view_samples_rates', {
      columns: { id: uuid().primaryKey(), rate: decimal({ precision: 4, scale: 2 }) },
    }).$view(['rate']);
    const drawn = new Set(
      Array.from({ length: 40 }, (_, seed) =>
        String((arbitrary(rates, { seed, run: 9 }) as { rate: unknown }).rate),
      ),
    );
    expect([...drawn].sort()).toEqual(['-99.99', '0', '0.01', '1', '99.99']);
    expect(sampleInput(rates)).toEqual({ rate: '1' });
  });

  test('what a node is sampled as is never part of what it publishes', () => {
    const shape = entity('view_samples_published', {
      columns: { id: uuid().primaryKey(), site: url(), rate: decimal() },
    }).$view(['site', 'rate']);
    const { properties } = shape.node;
    expect(properties?.['site']).toMatchObject({ kind: 'string' });
    expect(properties?.['site']?.format).toBeUndefined();
    expect(properties?.['rate']).toMatchObject({ kind: 'string' });
    expect(properties?.['rate']?.values).toBeUndefined();
  });
});
