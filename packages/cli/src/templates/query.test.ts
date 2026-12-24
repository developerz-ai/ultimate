// `x g query`: the declaration's two halves name ONE order, and its unit test stores rows when
// the slice still takes the row `x g entity` scaffolds. A query's `sql` builds the statement
// Postgres runs and its thunk is what the in-memory driver reads; ordered differently, a bounded
// read answers different rows by driver and every test on memory stays green.

import { describe, expect, test } from 'bun:test';
import { entityFiles } from './entity';
import { queryFiles } from './query';
import { resourceFiles } from './resource';
import { COLUMN_TYPES } from './row-shape';

const target = { surfaceDir: 'apps/web/app', feature: 'invoice', dbModule: '@ledger/db' } as const;

const textAt = (files: readonly { path: string; contents: unknown }[], suffix: string): string => {
  const file = files.find((one) => one.path.endsWith(suffix));
  if (file === undefined) return expect.unreachable(`nothing emitted ends with ${suffix}`);
  return String(file.contents);
};

/** `.orderBy('createdAt', 'desc')` → `['createdAt', 'desc']`; an absent direction is `asc`. */
const SCAFFOLD_ENTITY = textAt(entityFiles('invoice', target), '/entity.ts');

describe('unit · x g query has one source of tenancy, the actor', () => {
  for (const live of [false, true]) {
    test(`${live ? 'live' : 'one-shot'}: no org in the input, the filter or the policy`, () => {
      const files = queryFiles('invoice-search', { ...target, live });
      const query = textAt(files, `/${live ? 'live' : 'queries'}/invoice-search.ts`);
      // Bounded: an unbounded `limit` is one request away from reading the whole table.
      expect(query).toContain(
        'input: t.object({\n    limit: t.number.int().min(1).max(500).default(50),',
      );
      expect(query).not.toContain('.where({ orgId })');
      expect(query).not.toContain('orgId:');
      const policy = textAt(files, '/policy.ts');
      expect(policy).not.toMatch(/Read = can<[^>]*>\(/);
      expect(policy).toContain(
        "({ actor }) => actor !== null && typeof actor.orgId === 'string' && actor.orgId !== '',",
      );
    });
  }
});

// The read answered the whole row — the tenant column, and any column added later, on the wire with
// no edit — while the action beside it answered the slice's `…View`, whose comment says the tenant
// column is not in it. One wire shape per slice: the read answers the view too.
describe('unit · x g query answers the slice’s view, never the whole row', () => {
  for (const live of [false, true]) {
    test(`${live ? 'live' : 'one-shot'}: the rows are projected through InvoiceView`, () => {
      const dir = live ? 'live' : 'queries';
      const files = queryFiles('invoice-search', { ...target, live });
      const query = textAt(files, `/${dir}/invoice-search.ts`);
      expect(query).toContain("import { type Invoice, InvoiceView } from '../entity';");
      expect(query).toContain('const viewOf = (row: Invoice): InvoiceView => {');
      expect(query).toContain('const keys = InvoiceView.$keys;');
      expect(query).toContain("from<InvoiceView>('invoices', async () => {");
      expect(query).toContain('return rows.map(viewOf);');
      expect(query).not.toContain('from<Invoice>(');
      // The order the SQL names is over columns the view still carries, so the in-memory half of
      // the read can apply it: a sort key the projection dropped is X_QUERY_COLUMN_UNSELECTED.
      const view = textAt(entityFiles('invoice', target), '/entity.ts');
      for (const column of ['id', 'title', 'createdAt']) expect(view).toContain(`'${column}'`);
    });
  }

  // Never an import of a name the author's entity.ts does not export, nor a sort the projected rows
  // cannot answer: such a slice keeps the row, as every read did before the view.
  test('a slice with no view, or one without the sorted columns, answers the row', () => {
    const noView = SCAFFOLD_ENTITY.slice(0, SCAFFOLD_ENTITY.indexOf('// What leaves the server'));
    const narrow = SCAFFOLD_ENTITY.replace("'createdAt']);", ']);').replace(", 'createdAt',", ',');
    expect(noView).not.toContain('InvoiceView');
    expect(narrow).not.toBe(SCAFFOLD_ENTITY);
    for (const sliceEntity of [noView, narrow]) {
      const query = textAt(
        queryFiles('invoice-search', { ...target, sliceEntity }),
        '/queries/invoice-search.ts',
      );
      expect(query).toContain("import type { Invoice } from '../entity';");
      expect(query).toContain("from<Invoice>('invoices', () => repo.list(limit, sort, dir))");
      expect(query).not.toContain('InvoiceView');
    }
    // The scaffold's own entity, handed over as if on disk, reads through its view.
    const scaffolded = textAt(
      queryFiles('invoice-search', { ...target, sliceEntity: SCAFFOLD_ENTITY }),
      '/queries/invoice-search.ts',
    );
    expect(scaffolded).toContain("from<InvoiceView>('invoices'");
  });

  test('the emitted test pins the wire shape: the view’s keys, and no org', () => {
    const spec = textAt(
      queryFiles('invoice-search', { ...target, sliceEntity: SCAFFOLD_ENTITY }),
      '/queries/invoice-search.test.ts',
    );
    expect(spec).toContain(
      'expect(Object.keys(row).sort()).toEqual([...InvoiceView.$keys].sort());',
    );
    expect(spec).toContain("expect(row).not.toHaveProperty('orgId');");
  });
});

describe('unit · x g query filters its SQL exactly when the repo’s own list does', () => {
  const archivable = entityFiles('invoice', { ...target, archivable: true });
  const sliceEntity = textAt(archivable, '/entity.ts');
  const repo = textAt(archivable, '/repo.ts');
  const FILTER = '.where({ archivedAt: null })';
  const read = (sliceRepo: string): string =>
    textAt(
      queryFiles('invoice-search', { ...target, sliceEntity, sliceRepo }),
      '/queries/invoice-search.ts',
    );

  test('a list that reads the rows nobody archived, and the SQL that says so', () => {
    expect(repo).toContain(FILTER);
    expect(read(repo)).toContain(FILTER);
  });

  test('a list that reads every row, beside an archive() that writes the column', () => {
    const everyRow = repo.replace(FILTER, '');
    expect(everyRow).toContain('archivedAt: at');
    expect(read(everyRow)).not.toContain(FILTER);
  });

  test('a list this cannot see into is taken to filter, as the scaffold’s does', () => {
    expect(read(`${repo.replace('function list(', 'function rows(')}`)).toContain(FILTER);
  });
});

describe('unit · x g query orders its SQL and its in-memory read the same way', () => {
  for (const live of [false, true]) {
    test(`${live ? 'live' : 'one-shot'}: the first sort key and its direction are the repo's own`, () => {
      const dir = live ? 'live' : 'queries';
      const query = textAt(
        queryFiles('invoice-search', { ...target, live }),
        `/${dir}/invoice-search.ts`,
      );
      const repo = textAt(entityFiles('invoice', target), '/repo.ts');
      // The thunk IS `repo.list`, handed the same sort, so the SQL's order starts where the repo's
      // does — the same two names, in both files, and the same defaults behind them.
      expect(query).toContain('await repo.list(limit, sort, dir);');
      expect(repo).toContain('.orderBy(sort, dir)');
      expect(query).toContain('.orderBy(sort, dir)');
      expect(repo).toContain("sort: ListSort = 'createdAt',");
      expect(repo).toContain("dir: 'asc' | 'desc' = 'desc',");
      expect(query).toContain(".default('createdAt'),");
      expect(query).toContain(".default('desc'),");
      // The sortable columns are one closed set, the repo's `ListSort`.
      expect(repo).toContain("export type ListSort = 'createdAt' | 'title';");
      expect(query).toContain("export const invoiceSearchSorts = ['createdAt', 'title'] as const;");
      // And it stays total: the primary key last, in the direction the handle appends it.
      expect(query).toContain(".orderBy('id', dir)");
    });
  }

  test('the emitted test pins the direction in the SQL text, not only that an ORDER BY exists', () => {
    const spec = textAt(queryFiles('invoice-search', target), '/queries/invoice-search.test.ts');
    expect(spec).toContain(`expect(text).toContain('order by "createdat" desc');`);
  });
});

describe('unit · x g query stores rows when the slice still takes the scaffold row', () => {
  const STORED = 'stored rows read back newest first, bounded, and never another org';

  test('told the scaffold entity, the unit test reads back rows it stored — newest first', () => {
    const spec = textAt(
      queryFiles('invoice-search', { ...target, sliceEntity: SCAFFOLD_ENTITY }),
      '/queries/invoice-search.test.ts',
    );
    expect(spec).toContain(STORED);
    expect(spec).toContain("import { driver } from '@ledger/db';");
    expect(spec).toContain("import * as repo from '../repo';");
    expect(spec).toContain("expect(page.map((row) => row.title)).toEqual(['third', 'second']);");
  });

  test('a live query gets the same case in its UNIT file, never in the live suite', () => {
    const files = queryFiles('invoice-feed', {
      ...target,
      live: true,
      sliceEntity: SCAFFOLD_ENTITY,
    });
    expect(textAt(files, '/live/invoice-feed.test.ts')).toContain(STORED);
    expect(textAt(files, '/live/invoice-feed.live.test.ts')).not.toContain(STORED);
  });

  test('a live query’s LIVE suite subscribes for real, as two orgs', () => {
    const live = textAt(
      queryFiles('invoice-feed', { ...target, live: true, sliceEntity: SCAFFOLD_ENTITY }),
      '/live/invoice-feed.live.test.ts',
    );
    // Through the `subscribe` fixture — a sync node — over the module's own registered export.
    expect(live).toContain('const api = defineApi({ queries: { invoiceFeed } });');
    expect(live).toContain('const live = api.queries.invoiceFeed;');
    // `defineApi` is an app's one registration path: generated code never reaches a loader.
    expect(live).toContain("import { defineApi } from '@ultimat3/action';");
    expect(live).not.toContain('registerQuer');
    // ONE input for both orgs: the window is the subscriber's tenant, never a parameter.
    expect(live).toContain('const ours = await subscribe<Row>(live, input, readerOf(orgId));');
    expect(live).toContain('subscribe<Row>(live, input, readerOf(otherOrg));');
    expect(live).not.toContain('orgId: org, limit');
    expect(live).toContain("expect(theirs.rows().map((row) => row.title)).toEqual(['theirs']);");
    // With no row it can spell, the live suite stays the declaration's and subscribes to nothing.
    const bare = textAt(queryFiles('invoice-feed', { ...target, live: true }), '.live.test.ts');
    expect(bare).not.toContain('subscribe');
  });

  test('an entity an author reshaped, or none at all, gets the cases that need no row', () => {
    const reshaped = SCAFFOLD_ENTITY.replace('    title: text(', '    headline: text(');
    expect(reshaped).not.toBe(SCAFFOLD_ENTITY);
    for (const sliceEntity of [reshaped, undefined]) {
      const spec = textAt(
        queryFiles('invoice-search', {
          ...target,
          ...(sliceEntity === undefined ? {} : { sliceEntity }),
        }),
        '/queries/invoice-search.test.ts',
      );
      expect(spec).not.toContain(STORED);
      expect(spec).not.toContain('../repo');
      expect(spec).toContain('an org with no rows reads empty');
    }
  });

  // The stored-row cases read `row.<label>`: every pair of columns a slice can be given either has
  // one, or stores no row at all.
  test('a slice whose rows a test stores always has a column to name them by', () => {
    const kinds = COLUMN_TYPES.flatMap((type) =>
      [false, true].map((nullable) => ({ type, nullable })),
    );
    let stored = 0;
    for (const first of kinds) {
      for (const second of kinds) {
        const columns = [
          { name: 'number', ...first },
          { name: 'title', ...second },
        ];
        const files = entityFiles('invoice', { ...target, columns });
        const slice = {
          ...target,
          sliceEntity: textAt(files, '/entity.ts'),
          sliceRepo: textAt(files, '/repo.ts'),
        };
        const texts = [false, true].flatMap((live) =>
          queryFiles('invoice-search', { ...slice, live }).map((file) => String(file.contents)),
        );
        if (texts.some((text) => text.includes('repo.insert(draft)'))) stored += 1;
        expect(texts.filter((text) => /\brow\.undefined\b/.test(text))).toEqual([]);
      }
    }
    // One of the two is a required text: 12 + 12 - 1 pairs.
    expect(stored).toBe(23);
  });

  test('x g resource hands its own entity to its live query', () => {
    const files = resourceFiles('invoice', { surfaceDir: 'apps/web/app', feature: 'invoice' });
    expect(textAt(files, '/live/invoice-list.test.ts')).toContain(STORED);
  });
});

describe('unit · the scaffold dashboard asks within the bound', () => {
  test("its ROW_LIMIT is no more than the generated query's max", async () => {
    // The dashboard reads `postList({ limit: ROW_LIMIT })`: past the max, every signed-in render of
    // a fresh `x new` app's `/dashboard` is X_INPUT_INVALID (the sign-in e2e caught it at 400).
    const page = await Bun.file(new URL('./scaffold-dashboard-example.ts', import.meta.url)).text();
    const rows = Number(/const ROW_LIMIT = (\d+);/.exec(page)?.[1]);
    const query = textAt(queryFiles('post-list', target), '/queries/post-list.ts');
    const max = Number(/limit: t\.number\.int\(\)\.min\(1\)\.max\((\d+)\)/.exec(query)?.[1]);
    expect(rows).toBeGreaterThan(0);
    expect(rows).toBeLessThanOrEqual(max);
  });
});

// The one template that spliced the RAW name into a string literal, as a placeholder MCP tool
// description the gate then passed (D5). Like an action, a generated read declares no tool: a
// placeholder description is worse than none, so neither the name nor the tool reaches the file.
describe('unit · a generated query exposes no MCP tool with a placeholder description', () => {
  test('an ordinary name: no mcp key, and the comment says how to write one', () => {
    const query = textAt(queryFiles('invoice-search', target), '/queries/invoice-search.ts');
    expect(query).not.toContain('edit this description');
    expect(query).not.toMatch(/^\s*mcp:/m);
    expect(query).toContain("mcp: { expose: true, description: '…' }");
  });

  test('a quote in the name never reaches the file as code', () => {
    const files = queryFiles("posts' + process.exit(7) + '", target);
    const query = textAt(files, '/queries/posts-process-exit-7.ts');
    expect(query).not.toContain('process.exit(7)');
  });

  test('the live read x g resource writes declares no tool either', () => {
    const query = textAt(queryFiles('post-feed', { ...target, live: true }), '/live/post-feed.ts');
    expect(query).not.toMatch(/^\s*mcp:/m);
  });
});
