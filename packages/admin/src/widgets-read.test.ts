// Read mode: what the detail row and the list cell actually put on screen. Driven through the
// inert factory (`inert-jsx-fixture.ts`), the same server path `@ultimat3/render` has — a view is a
// plain function of props here, exactly as `renderToHtml` calls it.
//
// The assertions are on the PROPS the admin handed a design-system component, not on the markup
// ui chose to emit for them: `<Money value={…}>` is this package's contract, `<span class="money">`
// is ui's and changes without this package changing.

import { describe, expect, test } from 'bun:test';
import { byComponent, byTag, isRenderNode, nodesOf, one } from '@ultimat3/core/render-nodes';
import { registerCatalog } from '@ultimat3/i18n';
import type { AdminField } from './fields';
import { renderHtml } from './inert-jsx-fixture';
import type { WidgetContext } from './widget-value';

// `widgets.tsx` is JSX: loaded after `@ultimat3/render/server` installs its `.tsx` loader, never
// statically — a static import compiles it to the classic factory first, and every screen a later
// file in this process renders through it dies with `React is not defined`.
await import('@ultimat3/render/server');
const { formatCalendarDate, Widget } = await import('./widgets');

// Distinctive probe strings, so an assertion names the KEY the view asked for rather than the
// English the framework catalog happens to ship. `registry-snapshot.ts` restores every catalog at
// this file's boundary, so nothing here reaches a neighbouring suite.
registerCatalog('en', {
  'admin.value.empty': 'EMPTY(probe)',
  'admin.value.true': 'YES(probe)',
  'admin.value.false': 'NO(probe)',
  'admin.invoice.field.total.option.live': 'LIVE(probe)',
  'shop.state.option.live': 'SHOP-LIVE(probe)',
});

const field = (over: Partial<AdminField>): AdminField => ({
  entity: 'invoice',
  name: 'total',
  type: 'money',
  widget: 'money',
  labelKey: 'admin.invoice.field.total',
  required: true,
  readOnly: false,
  sensitive: false,
  inList: true,
  filterable: false,
  sortable: true,
  searchable: false,
  ...over,
});

const ctx: WidgetContext = { timeZone: 'Europe/Madrid', locale: 'es-ES' };

const read = (f: Partial<AdminField>, value: unknown, over: Partial<WidgetContext> = {}): unknown =>
  Widget({ field: field(f), value, ctx: { ...ctx, ...over }, mode: 'read' });

const html = (f: Partial<AdminField>, value: unknown, over: Partial<WidgetContext> = {}): string =>
  renderHtml(read(f, value, over));

describe('the premise: these views compile to a factory this file understands', () => {
  // Every assertion below reads a tree. A component whose factory this walker does not recognise
  // walks to `[]` and serialises to `"[object Object]"` — 30 assertions that pass or fail on the
  // run's file order, silently. Fail here instead, naming it.
  test('a widget returns a node, not an opaque object', () => {
    expect(isRenderNode(read({}, { minor: 1, currency: 'EUR' }))).toBe(true);
  });
});

describe('an absent value renders the empty marker, never a blank cell', () => {
  const EMPTY_CASES: readonly (readonly [string, Partial<AdminField>])[] = [
    ['money', { widget: 'money', type: 'money' }],
    ['datetime', { widget: 'datetime', type: 'timestamptz' }],
    ['select', { widget: 'select', type: 'enum', values: ['draft'] }],
    ['reference', { widget: 'reference', type: 'relation' }],
    ['upload', { widget: 'upload', type: 'file' }],
  ];

  for (const [name, over] of EMPTY_CASES) {
    test(`${name} renders admin.value.empty`, () => {
      expect(html(over, null)).toContain('EMPTY(probe)');
    });
  }
});

describe('money', () => {
  test('the row value reaches <Money> whole — minor units and currency together', () => {
    const nodes = nodesOf(read({}, { minor: 1999, currency: 'EUR' }), { components: 'keep' });
    const money = one(byComponent(nodes, 'Money'), '<Money>');
    expect(money.props['value']).toEqual({ minor: 1999, currency: 'EUR' });
  });

  test('a float minor is refused here rather than rendered as a wrong amount', () => {
    expect(() => read({}, { minor: 19.99, currency: 'EUR' })).toThrow(
      expect.objectContaining({ code: 'X_ADMIN_FIELD_UNSUPPORTED' }),
    );
  });
});

describe('datetime', () => {
  test('an instant carries the actor zone and ui default formatting', () => {
    const nodes = nodesOf(
      read({ widget: 'datetime', type: 'timestamptz' }, '2026-08-18T23:30:00.000Z'),
      { components: 'keep' },
    );
    const when = one(byComponent(nodes, 'DateTime'), '<DateTime>');
    expect(when.props['value']).toBe('2026-08-18T23:30:00.000Z');
    expect(when.props['timeZone']).toBe('Europe/Madrid');
    // An instant genuinely HAS a zone, so it must not be pinned to the calendar formatter.
    expect(when.props['format']).toBeUndefined();
  });

  test('a calendar date is formatted by the zone-independent formatter, not the ambient one', () => {
    const nodes = nodesOf(read({ widget: 'datetime', type: 'date' }, '2026-08-18'), {
      components: 'keep',
    });
    const when = one(byComponent(nodes, 'DateTime'), '<DateTime>');
    expect(when.props['format']).toBe(formatCalendarDate);
  });

  test('no zone in the context is refused before anything is formatted', () => {
    expect(() =>
      read({ widget: 'datetime', type: 'timestamptz' }, '2026-08-18T00:00:00.000Z', {
        timeZone: '',
      }),
    ).toThrow(expect.objectContaining({ code: 'X_ADMIN_FIELD_UNSUPPORTED' }));
  });
});

describe('checkbox', () => {
  test('true and false read as words, not as an unticked box the operator cannot tell from empty', () => {
    const on = html({ widget: 'checkbox', type: 'boolean' }, true);
    const off = html({ widget: 'checkbox', type: 'boolean' }, false);
    expect(on).toContain('YES(probe)');
    expect(off).toContain('NO(probe)');
    expect(on).not.toContain('NO(probe)');
  });
});

describe('a value a reader is not told', () => {
  test('a NULL boolean is no answer, never "No"', () => {
    for (const unknown of [null, undefined]) {
      const shown = html({ widget: 'checkbox', type: 'boolean', nullable: true }, unknown);
      expect(shown).toContain('EMPTY(probe)');
      expect(shown).not.toContain('NO(probe)');
    }
  });

  test('a sensitive field is a mark, whatever its widget would have drawn', () => {
    for (const [widget, value] of [
      ['text-input', 'CANARY'],
      ['json-editor', { a: 'CANARY' }],
      ['reference', 'CANARY'],
      ['upload', 'CANARY'],
    ] as const) {
      const shown = html({ widget, type: 'text', sensitive: true }, value);
      expect(shown).toContain('[redacted]');
      expect(shown).not.toContain('CANARY');
    }
  });
});

describe('select', () => {
  test('the option label is keyed under the FIELD, so two enums never share a translation', () => {
    const out = html({ widget: 'select', type: 'enum', values: ['draft', 'live'] }, 'live');
    expect(out).toContain('LIVE(probe)');
    expect(out).not.toContain('SHOP-LIVE(probe)');
  });

  test('an overridden labelKey is the namespace the read view asks under', () => {
    const out = html(
      { widget: 'select', type: 'enum', labelKey: 'shop.state', values: ['live'] },
      'live',
    );
    expect(out).toContain('SHOP-LIVE(probe)');
  });

  test('a value with no label in the catalog reads as ITSELF — never as a ⟦missing key⟧', () => {
    const out = html({ widget: 'select', type: 'enum', values: ['draft', 'live'] }, 'draft');
    expect(out).toContain('>draft</span>');
    expect(out).not.toContain('⟦');
  });

  test('an enum value is a BADGE — a state reads as one; a locale or a zone stays text', () => {
    const state = nodesOf(read({ widget: 'select', type: 'enum', values: ['draft'] }, 'draft'), {
      components: 'keep',
    });
    expect(byComponent(state, 'Badge')).toHaveLength(1);
    const zone = nodesOf(read({ widget: 'timezone-picker', type: 'timezone' }, 'Europe/Paris'), {
      components: 'keep',
    });
    expect(byComponent(zone, 'Badge')).toHaveLength(0);
  });
});

describe('json', () => {
  test('a json value is pretty-printed inside the admin json block', () => {
    const out = html({ widget: 'json-editor', type: 'json' }, { a: [1, 2] });
    expect(out).toContain('class="x-admin-json"');
    expect(out).toContain('<pre');
    expect(out).toContain('"a"');
  });
});

describe('reference', () => {
  const relation = { widget: 'reference', type: 'relation', relation: { entity: 'customer' } };

  test('with a route table it links through hrefFor, with the id as the text', () => {
    const nodes = nodesOf(
      read(relation as Partial<AdminField>, 'c_9', {
        hrefFor: (entity, id) => `/back-office/${entity}/${id}`,
      }),
      { components: 'keep' },
    );
    const link = one(byTag(nodes, 'a'), '<a>');
    // `/customers/c_9` — pluralisation by concatenation, and it drops basePath. The route table
    // belongs to AdminApp; a widget three layers down does not get to guess it.
    expect(link.props['href']).toBe('/back-office/customer/c_9');
    expect(link.props['children']).toBe('c_9');
  });

  test('the entity name handed to hrefFor is the RELATION target, not the column', () => {
    const seen: string[] = [];
    read({ ...relation, name: 'customerId' } as Partial<AdminField>, 'c_9', {
      hrefFor: (entity) => {
        seen.push(entity);
        return null;
      },
    });
    expect(seen).toEqual(['customer']);
  });

  test('the label the page read of the target is the text; the id stays the address', () => {
    const nodes = nodesOf(
      read(relation as Partial<AdminField>, 'c_9', {
        hrefFor: (entity, id) => `/back-office/${entity}/${id}`,
        labelFor: (entity, id) => (entity === 'customer' && id === 'c_9' ? 'Acme' : undefined),
      }),
      { components: 'keep' },
    );
    const link = one(byTag(nodes, 'a'), '<a>');
    expect(link.props['href']).toBe('/back-office/customer/c_9');
    expect(link.props['children']).toBe('Acme');
    // A row the page read no label for — one this actor may not see — keeps its id.
    const other = nodesOf(
      read(relation as Partial<AdminField>, 'c_1', { labelFor: () => undefined }),
      { components: 'keep' },
    );
    expect(renderHtml(other)).toContain('c_1');
  });

  test('without a route table it is plain text — a wrong link is worse than no link', () => {
    const nodes = nodesOf(read(relation as Partial<AdminField>, 'c_9'), { components: 'keep' });
    expect(byTag(nodes, 'a')).toHaveLength(0);
    expect(renderHtml(read(relation as Partial<AdminField>, 'c_9'))).toContain('c_9');
  });

  test('an hrefFor that answers null for this row also renders plain text', () => {
    const nodes = nodesOf(read(relation as Partial<AdminField>, 'c_9', { hrefFor: () => null }), {
      components: 'keep',
    });
    expect(byTag(nodes, 'a')).toHaveLength(0);
  });
});

describe('upload', () => {
  test('a stored file renders its name behind its url', () => {
    const nodes = nodesOf(
      read({ widget: 'upload', type: 'file' }, { url: 'https://cdn.test/a.pdf', name: 'a.pdf' }),
      { components: 'keep' },
    );
    const link = one(byTag(nodes, 'a'), '<a>');
    expect(link.props['href']).toBe('https://cdn.test/a.pdf');
    expect(link.props['children']).toBe('a.pdf');
  });

  test('a javascript: url is dropped rather than rendered as an href', () => {
    const nodes = nodesOf(
      // eslint-disable-next-line no-script-url -- the value under test
      read({ widget: 'upload', type: 'file' }, { url: 'javascript:alert(1)', name: 'evil' }),
      { components: 'keep' },
    );
    const link = one(byTag(nodes, 'a'), '<a>');
    expect(link.props['href']).toBeUndefined();
    // The name still renders: the row is visible, the scheme is not clickable.
    expect(link.props['children']).toBe('evil');
  });
});

describe('the default branch', () => {
  test('a plain text value renders as itself', () => {
    expect(html({ widget: 'text-input', type: 'text', name: 'title' }, 'Hello')).toBe(
      '<span>Hello</span>',
    );
  });

  test('a number renders its digits rather than the empty marker', () => {
    expect(html({ widget: 'number-input', type: 'number', name: 'qty' }, 0)).toBe('<span>0</span>');
  });
});
