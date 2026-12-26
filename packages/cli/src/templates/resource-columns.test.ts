// `x g resource invoice number:text amount:money …`: the columns named once reach every file that
// spells a row, the default pair reaches none, and the form posts what the create action takes. The
// default resource is `entity.test.ts` and `resource-form-island.test.ts`.

import { describe, expect, test } from 'bun:test';
import { mountIsland } from '@ultimat3/testing';
import { readColumns } from '../generate-columns';
import type { GenerateOptions } from '../generate-files';
import { generate } from '../generate-files';
import { buildIslands } from '../island-bundle';
import { fixtureAppRoot, labelled } from './island-fixture';
import { readRowShape, rowLabelOf, rowSortsOf } from './row-shape';
import { sliceRowShape, sliceTakesScaffoldRow } from './slice-foundation';

// Every type, one of them nullable per kind that allows it, and the two names a naive form breaks
// on: `state` is a local of the form, `status` a word its test selects by.
const WORDS = [
  'number:text',
  'state:text:nullable',
  'status:text',
  'quantity:integer',
  'weight:integer:nullable',
  'paid:boolean',
  'amount:money',
  'fee:money:nullable',
  'due:date',
  'sent:date:nullable',
  'customer:uuid',
];
const SLICE = 'apps/web/app/invoice';
const target = { surfaceDir: 'apps/web/app', feature: 'invoice' };

const run = (options: GenerateOptions): ReadonlyMap<string, string> =>
  new Map(generate(options).map((file) => [file.path, String(file.contents)]));

const resource = (words: readonly string[] = WORDS): ReadonlyMap<string, string> => {
  const columns = readColumns(words, 'resource', 'invoice');
  return run({ kind: 'resource', name: 'invoice', ...(columns === undefined ? {} : { columns }) });
};

const fileOf = (files: ReadonlyMap<string, string>, path: string): string => {
  const source = files.get(`${SLICE}/${path}`);
  expect(source, path).toBeDefined();
  return source ?? '';
};

describe('unit · the columns x g resource is given reach every file that spells a row', () => {
  test('no file still names a column of the default pair', () => {
    const offenders = [...resource()].flatMap(([path, source]) =>
      source
        .split('\n')
        .filter((line) => /\bprice\b|\.title\b|'title'|titleLabel|\btitle: t\.string/.test(line))
        // A page's own heading and a photographed state's caption are titles, not columns.
        .filter((line) => !/PageHeader|caption=|meta\.title|page\.|pages\.|\.title'/.test(line))
        .map((line) => `${path}: ${line.trim()}`),
    );
    expect(offenders).toEqual([]);
  });

  test('a column named as a member of every object is labelled like any other', () => {
    const label = 'Constructor (ausführliche Bezeichnung)';
    const files = [...resource(['constructor:text'])].map(([, source]) => source);
    expect(files.filter((source) => source.includes('[native code]'))).toEqual([]);
    expect(files.some((source) => source.includes(`constructor: '${label}'`))).toBe(true);
  });

  test('the entity declares each, under the rule its type earns', () => {
    const entity = fileOf(resource(), 'entity.ts');
    expect(entity).toContain('    number: text({ max: 200 }),');
    expect(entity).toContain('    weight: integer().nullable(),');
    expect(entity).toContain('    sent: date().nullable(),');
    expect(entity).toContain(
      "invariant('invoice_number_not_blank', c.number.trimmed().minLength(1))",
    );
    expect(entity).toContain("invariant('invoice_amount_non_negative', c.amount.minor.atLeast(0))");
    // Null is a value a nullable column may hold: no rule refuses it.
    expect(entity).not.toContain('invoice_fee_non_negative');
    expect(entity).not.toContain('invoice_state_not_blank');
  });

  test('what is read back off that entity is what was asked for', () => {
    const entity = fileOf(resource(), 'entity.ts');
    expect(readRowShape(entity)).toEqual({
      columns: readColumns(WORDS, 'resource', 'invoice') ?? [],
      archivable: true,
    });
  });

  test('the list sorts by the first required text, and so does the page', () => {
    const files = resource();
    expect(fileOf(files, 'repo.ts')).toContain("export type ListSort = 'createdAt' | 'number';");
    expect(fileOf(files, 'live/invoice-list.ts')).toContain("['createdAt', 'number'] as const");
    expect(files.get('apps/web/app/invoices/page.test.ts')).toContain('?sort=number&dir=asc');
  });

  // A filtered write (`updateWhereReturning`) reports a count, not a row: a live list then keeps the
  // archived row on screen until the next write to the table.
  test('a row is archived by id, so a live list is told which row left', () => {
    const repo = fileOf(resource(), 'repo.ts');
    expect(repo).toContain('return db.invoices.update(id, { archivedAt: at });');
    expect(repo).not.toContain('updateWhere');
    expect(fileOf(resource(), 'live/invoice-list.live.test.ts')).toContain('repo.archive(');
  });

  test('a catalog label for each column, and yes/no only where a checkbox needs them', () => {
    const catalogOf = (words?: readonly string[]): string =>
      resource(words).get('packages/i18n/catalogs/en.json') ?? '{}';
    expect(JSON.parse(catalogOf())).toMatchObject({
      app: { invoice: { numberLabel: 'Number', yes: 'Yes', no: 'No' } },
      admin: { invoices: { field: { archivedAt: 'Archived at' } } },
    });
    expect(catalogOf(['number:text'])).not.toContain('"yes"');
  });

  test('a resource with no amount asks for no currency', () => {
    const files = resource(['number:text']);
    expect(fileOf(files, 'invoice-form.island.tsx')).not.toMatch(/currency|fromDecimal/);
    expect(files.get('apps/web/app/invoices/page.tsx')).not.toMatch(/CURRENCY|Money/);
  });
});

describe('unit · the page budget of a resource with named columns', () => {
  // Bytes from `x build --target static` over one scaffolded app holding all six, 2026-12-25
  // (`resource-page.ts`): every `Input` in its `Field`, a yes/no as a `Checkbox` with its own label.
  const SEVEN = 'title:text body:text more:text price:money done:boolean day:date count:integer';
  test.each([
    [['title:text'], 87_446],
    [['title:text', 'body:text'], 87_606],
    [['title:text', 'body:text', 'more:text'], 87_758],
    [['title:text', 'done:boolean'], 89_020],
    [['title:text', 'fee:money'], 102_606],
    [SEVEN.split(' '), 104_910],
  ])('%p holds its measured weight, with room and without 15 kB to spare', (words, measured) => {
    const page = resource(words).get('apps/web/app/invoices/page.tsx') ?? '';
    const budget = Number(/budget: \{ js: '(\d+)kb' \}/.exec(page)?.[1]) * 1024;
    expect(budget).toBeGreaterThan(measured + 2_000);
    expect(budget).toBeLessThan(measured + 5_000);
  });
});

describe('unit · a generator writing into such a slice follows its columns', () => {
  const sliceEntity = fileOf(resource(), 'entity.ts');
  const sliceRepo = fileOf(resource(), 'repo.ts');
  const into = (kind: GenerateOptions['kind'], name: string): ReadonlyMap<string, string> =>
    run({ kind, name, feature: 'invoice', sliceEntity, sliceRepo });

  test('an action declares the label column, and its test stores the slice’s own row', () => {
    const files = into('action', 'send-invoice');
    // Declared, not answered yet: the body refuses until its author writes it.
    expect(fileOf(files, 'actions/send-invoice.ts')).toContain(
      'output: t.object({ id: t.uuid, number: t.string }),',
    );
    const suite = fileOf(files, 'actions/send-invoice.test.ts');
    expect(suite).toContain("{ orgId, number: 'kept', status: 'some text', quantity: 3");
    // Left out of the insert, which is what makes a column optional.
    expect(suite).not.toMatch(/\b(?:fee|weight|sent)\b/);
  });

  test('a mutator sets it, a query sorts by it, and a query keeps the archived rows out', () => {
    expect(fileOf(into('mutator', 'rename-invoice'), 'actions/rename-invoice.ts')).toContain(
      'number: input.number',
    );
    const query = fileOf(into('query', 'recent-invoices'), 'queries/recent-invoices.ts');
    expect(query).toContain("['createdAt', 'number'] as const");
    expect(query).toContain('.where({ archivedAt: null })');
  });

  test('a repo that does not filter archived rows gets a query that does not either', () => {
    const unfiltered = sliceRepo.replaceAll(/[^\n]*archivedAt[^\n]*\n/g, '');
    const files = run({
      kind: 'query',
      name: 'recent-invoices',
      feature: 'invoice',
      sliceEntity,
      sliceRepo: unfiltered,
    });
    expect(fileOf(files, 'queries/recent-invoices.ts')).not.toContain('.where(');
  });

  test('a rule the author added to named columns is a row no test here may guess', () => {
    expect(sliceRowShape(target, sliceEntity, sliceRepo)).toBeDefined();
    const ruled = sliceEntity.replace(
      '  invariants: (c) => [',
      "  invariants: (c) => [\n    invariant('invoice_number_shape', c.number.minLength(20)),",
    );
    expect(ruled).not.toBe(sliceEntity);
    expect(sliceRowShape(target, ruled, sliceRepo)).toBeUndefined();
    // And the three that move the default pair refuse a slice that has other columns.
    expect(sliceTakesScaffoldRow(target, sliceEntity, sliceRepo)).toBe(false);
  });

  test('the label column of a slice on disk is the one its repo sorts by', () => {
    expect(rowLabelOf(sliceEntity, sliceRepo).column).toBe('number');
    // No `ListSort` to read: `title` where there is one, else the first required text.
    const entityOf = (columns: string) => `export const x = entity('xs', { columns: ${columns} });`;
    expect(rowLabelOf(entityOf('{ slug: text(), title: text() }')).column).toBe('title');
    expect(rowLabelOf(entityOf('{ note: text().nullable(), slug: text() }')).column).toBe('slug');
    expect(rowLabelOf().column).toBe('title');
  });

  test('columns nobody can read, or none that names a row, are said and never guessed', () => {
    const spread =
      "export const invoice = entity('invoices', { columns: { ...base, note: text() } });";
    const held = "export const invoice = entity('invoices', { columns });";
    const wordless =
      "export const invoice = entity('invoices', { columns: { id: uuid(), n: integer() } });";
    for (const source of [spread, held, wordless]) {
      expect(rowLabelOf(source).column).toBeUndefined();
      expect(rowLabelOf(source).why).toContain('../entity');
      expect(rowSortsOf(source)).toEqual(['id']);
    }
    // Every generated file of such a slice reads `id` alone, and says why.
    const errors = 'export class InvoiceNotFoundError extends UltimateError {}\n';
    const repo = 'export async function byId(id: string) {}\n';
    const slice = { feature: 'invoice', sliceEntity: spread, sliceRepo: repo, sliceErrors: errors };
    const written = (kind: 'action' | 'mutator' | 'query', path: string) =>
      fileOf(run({ kind, name: 'close', ...slice }), path);
    const action = written('action', 'actions/close.ts');
    expect(action).toContain('output: t.object({ id: t.uuid }),');
    const mutator = written('mutator', 'actions/close.ts');
    expect(mutator).toContain('output: t.object({ id: t.uuid }),');
    const query = written('query', 'queries/close.ts');
    expect(query).toContain("export const closeSorts = ['id'] as const;");
    for (const source of [action, mutator, query]) {
      expect(source).not.toContain('title');
      expect(source).toContain('could not be read');
    }
  });
});

describe('unit · the form such a resource emits', () => {
  test('posts each column as its type, and null for a nullable one left blank', async () => {
    const calls: unknown[] = [];
    const files = [...resource()].map(([path, contents]) => ({ path, contents }));
    using root = await fixtureAppRoot('resource-columns', files);
    using mounted = await mountIsland({
      build: buildIslands,
      root: root.path,
      file: `${SLICE}/invoice-form.island.tsx`,
      props: {
        endpoint: '/api/invoices/create',
        locale: 'en',
        currency: 'USD',
        labels: {
          ...Object.fromEntries(WORDS.map((word) => [word.split(':')[0], word.split(':')[0]])),
          submit: 'Save',
          saved: 'Saved',
          retry: 'Try again',
        },
      },
      shell: '<p>Loading</p>',
      globals: {
        fetch: (_url: string, init: { body: string }): Promise<Response> => {
          calls.push(JSON.parse(init.body));
          return Promise.resolve(Response.json({ id: 'created' }));
        },
      },
    });

    const typed = { number: 'INV-7', status: 'open', quantity: '12 boxes', amount: '9.99' };
    const rest = { due: '2026-01-31', customer: '00000000-0000-4000-8000-00000000000a' };
    // Every value before the first event, as an autofill lands them: a form that re-sets one
    // control when another changes loses all but the first.
    const fields = Object.entries({ ...typed, ...rest }).map(([label, value]) => {
      const field = labelled(mounted, label);
      expect(field, label).not.toBeNull();
      if (field !== null) field.value = value;
      return field;
    });
    for (const field of fields) expect(mounted.fire(field, 'input')).toBe(true);
    expect(mounted.fire('form', 'submit', { preventDefault: () => {} })).toBe(true);
    for (let tick = 0; tick < 50 && calls.length === 0; tick += 1) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }

    expect(calls).toEqual([
      {
        number: 'INV-7',
        state: null,
        status: 'open',
        // Not a whole number: sent as typed, so the server refuses it by name. Never NaN, which
        // JSON writes as null and a nullable column would then store.
        quantity: '12 boxes',
        weight: null,
        paid: false,
        amount: { minor: 999, currency: 'USD' },
        fee: null,
        due: '2026-01-31',
        sent: null,
        customer: '00000000-0000-4000-8000-00000000000a',
      },
    ]);
  }, 60_000);
});
