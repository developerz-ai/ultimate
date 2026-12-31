// A price in the edit form is typed as the list shows it: `19.99` for $19.99, `19,99` where the
// operator's locale writes that, whole yen, three places for a dinar. And a post keeps the meaning
// it had where it was typed, whichever version of this admin drew the form or reads it.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ctxOf, keyedFingerprint, runWithContext, userActor } from '@ultimat3/core';
import { clearRegistry, database, entity, memoryDriver, money, text, uuid } from '@ultimat3/entity';
import { FRAMEWORK_CATALOGS, registerCatalog } from '@ultimat3/i18n';
import {
  defineRoles,
  knownPermissions,
  permissionDeclarationSites,
  restorePermissions,
  roleDefinitions,
} from '@ultimat3/policy';
import { numeric } from '@ultimat3/schema';
import type { AdminApp } from './admin';
import { browserForm } from './browser-form-fixture';
import { VERSION_FIELD } from './row-version';
import { validateInput } from './validate';

const { renderComponent } = await import('@ultimat3/render/server');
const { defineAdmin } = await import('./admin');
const { adminRouteMatch } = await import('./routes');

const previousRoles = roleDefinitions();
const previousPermissions = knownPermissions();
const previousPermissionSites = permissionDeclarationSites();

const plans = entity('mf_plans', {
  columns: {
    id: uuid().primaryKey(),
    title: text({ max: 40 }),
    price: money(),
    fee: money().nullable(),
  },
});
const db = database({ plans }, { driver: memoryDriver() });
let admin: AdminApp;

beforeAll(() => {
  admin = defineAdmin({ basePath: '/mf', entities: [plans], db });
  defineRoles({
    ...previousRoles,
    keeper: { grants: ['admin:read', 'admin:write', 'mf_plans:read', 'mf_plans:write'] },
  });
});

afterAll(() => {
  defineRoles(previousRoles);
  restorePermissions(previousPermissions, previousPermissionSites);
  clearRegistry();
});

type Form = Readonly<Record<string, string>>;

const ask = (path: string, locale: string, form?: Form) =>
  runWithContext(
    ctxOf({ actor: userActor({ id: 'u-1', roles: ['keeper'] }), tz: 'UTC', locale }),
    async () => {
      const url = `http://localhost${path}`;
      const matched = adminRouteMatch(admin, new URL(url).pathname);
      if (matched === null) return expect.unreachable(`no admin route matches ${path}`);
      const response = await matched.route.respond({
        ctx: await admin.requestCtx(new Request(url)),
        params: matched.params,
        url,
        method: form === undefined ? 'GET' : 'POST',
        form: form ?? null,
      });
      const html =
        response.kind === 'document'
          ? await renderComponent(() => response.body, {}, 'apps/admin/app/admin/page.tsx')
          : '';
      return { status: response.kind === 'document' ? response.status : 303, html };
    },
  );

interface Amount {
  readonly minor: number;
  readonly currency: string;
  readonly scale?: number;
}
const planAt = async (price: Amount): Promise<string> =>
  (await db.plans.insert({ title: 'Plan', price })).id;
const priceOf = async (id: string) => (await db.plans.where({ id }).one())?.price;
const planTitled = (title: string) => db.plans.where({ title }).one();
const edit = (id: string): string => `/mf/mf_plans/${id}/edit`;
const drawn = async (id: string, locale: string): Promise<Form> =>
  (await browserForm((await ask(edit(id), locale)).html)).entries;

describe('unit · a price is typed as it is shown', () => {
  const CASES: readonly (readonly [string, Amount, string, string, string, Amount])[] = [
    // [locale, stored, in the box, in the list, typed, stored after]
    [
      'en',
      { minor: 1999, currency: 'USD' },
      '19.99',
      '$19.99',
      '25',
      { minor: 2500, currency: 'USD' },
    ],
    [
      'en',
      { minor: 2500, currency: 'USD' },
      '25.00',
      '$25.00',
      '19.99',
      { minor: 1999, currency: 'USD' },
    ],
    [
      'de-DE',
      { minor: 1999, currency: 'EUR' },
      '19,99',
      '19,99',
      '1.234,5',
      { minor: 123_450, currency: 'EUR' },
    ],
    [
      'de-DE',
      { minor: 500, currency: 'EUR' },
      '5,00',
      '5,00',
      '19,99',
      { minor: 1999, currency: 'EUR' },
    ],
    [
      'en',
      { minor: 1200, currency: 'JPY' },
      '1200',
      '¥1,200',
      '25',
      { minor: 25, currency: 'JPY' },
    ],
    [
      'en',
      { minor: 1234, currency: 'KWD' },
      '1.234',
      '1.234',
      '25',
      { minor: 25_000, currency: 'KWD' },
    ],
    [
      'de-DE',
      { minor: 1234, currency: 'KWD' },
      '1,234',
      '1,234',
      '2,5',
      { minor: 2500, currency: 'KWD' },
    ],
    [
      'en',
      { minor: -500, currency: 'USD' },
      '-5.00',
      '-$5.00',
      '-7.5',
      { minor: -750, currency: 'USD' },
    ],
    [
      'en',
      { minor: 2, currency: 'USD', scale: 6 },
      '0.000002',
      '$0.000002',
      '3',
      { minor: 3_000_000, currency: 'USD', scale: 6 },
    ],
    // Counted in whole dollars, and still a dollar box: cents may be typed into it.
    [
      'en',
      { minor: 5, currency: 'USD', scale: 0 },
      '5',
      '$5',
      '5.50',
      { minor: 550, currency: 'USD' },
    ],
  ];
  for (const [locale, stored, box, listed, typed, after] of CASES) {
    test(`${JSON.stringify(stored)} in ${locale}: the box says ${box}, and ${typed} is ${typed}`, async () => {
      const id = await planAt(stored);
      expect((await ask('/mf/mf_plans', locale)).html).toContain(listed);
      const form = await drawn(id, locale);
      expect(form['price']).toBe(box);

      expect((await ask(edit(id), locale, { ...form, title: 'Other' })).status).toBe(303);
      expect(await priceOf(id)).toEqual(stored);

      const again = await drawn(id, locale);
      expect((await ask(edit(id), locale, { ...again, price: typed })).status).toBe(303);
      expect(await priceOf(id)).toEqual(after);
    });
  }

  test('a create form with no currency of its own reads the amount in the one that is typed', async () => {
    const { entries } = await browserForm((await ask('/mf/mf_plans/new', 'de-DE')).html);
    for (const [currency, typed, minor] of [
      ['EUR', '19,99', 1999],
      ['JPY', '1999', 1999],
      ['KWD', '19,99', 19_990],
    ] as const) {
      const title = `New ${currency}`;
      const form = { ...entries, title, price: typed, 'price.currency': currency };
      expect((await ask('/mf/mf_plans/new', 'de-DE', form)).status).toBe(303);
      const made = await planTitled(title);
      expect([made?.price, made?.fee]).toEqual([{ minor, currency }, null]);
    }
  });
});

describe('unit · an amount that cannot be read is refused, never guessed', () => {
  test.each([
    ['en', '19,99'],
    ['de-DE', '19.99'],
    ['en', '19.999'],
    ['en', 'abc'],
    ['en', '99999999999999999999'],
  ])('%s: %s stays in the box, and the box says why', async (locale, typed) => {
    const id = await planAt({ minor: 100, currency: 'USD' });
    const refused = await ask(edit(id), locale, { ...(await drawn(id, locale)), price: typed });
    expect(refused.status).toBe(422);
    expect(await priceOf(id)).toEqual({ minor: 100, currency: 'USD' });
    const again = await browserForm(refused.html);
    expect(again.entries['price']).toBe(typed);
    // Beside the box and in the summary, whose link lands on it; and no word of minor units.
    expect(refused.html).toContain('href="#x-admin-field-price"');
    expect(refused.html).not.toContain('price.minor');
    expect(refused.html).toContain('aria-invalid="true"');
    // Typed again over the refusal, it is read as any other.
    const right = locale === 'en' ? '7.25' : '7,25';
    expect((await ask(edit(id), locale, { ...again.entries, price: right })).status).toBe(303);
    expect(await priceOf(id)).toEqual({ minor: 725, currency: 'USD' });
  });
});

describe('unit · the reason beside a refused amount', () => {
  // What an app's boot registers for a locale it ships.
  beforeAll(() => {
    registerCatalog('es', FRAMEWORK_CATALOGS['es'] ?? {});
  });

  const refusedIn = async (locale: string, price: string): Promise<string> => {
    const id = await planAt({ minor: 100, currency: 'USD' });
    return (await ask(edit(id), locale, { ...(await drawn(id, locale)), price })).html;
  };

  test("is a sentence in the operator's language, naming what was typed", async () => {
    const said = {
      en: ['is not part of an amount here', 'The most this amount in USD takes: 2'],
      es: ['no forma parte de un importe aquí', 'El máximo para este importe en USD: 2'],
    };
    for (const [locale, [mark, places]] of Object.entries(said)) {
      const comma = locale === 'en' ? '.' : ',';
      expect(await refusedIn(locale, '12a')).toContain(`“a” ${mark}`);
      expect(await refusedIn(locale, `19${comma}999`)).toContain(places ?? '');
      // Never the parser's own line, which is a developer's, and never a key nobody translated.
      expect(await refusedIn(locale, 'abc')).not.toContain('could not be read as');
      expect(await refusedIn(locale, 'abc')).not.toContain('⟦money');
    }
  });

  test('what was typed is text in it, whatever it spells', async () => {
    const html = await refusedIn('en', '1<img src=x>');
    expect(html).toContain('“&lt;”');
    expect(html).not.toContain('<img src=x>');
  });
});

describe('unit · a form keeps the meaning it was drawn with', () => {
  const USD = { minor: 1999, currency: 'USD' } as const;
  const versionOf = (form: Form): Form => ({ [VERSION_FIELD]: form[VERSION_FIELD] ?? '' });

  /** What 33.2.0 drew, and so what a tab opened before the deploy posts: minor units. */
  const before = async (id: string, stored: Amount): Promise<Form> => ({
    ...versionOf(await drawn(id, 'en')),
    _drawn: JSON.stringify({
      price: keyedFingerprint(
        [
          String(stored.minor),
          stored.currency,
          stored.scale === undefined ? '' : String(stored.scale),
        ],
        'admin.drawn',
      ),
    }),
    price: String(stored.minor),
    'price.currency': stored.currency,
    ...(stored.scale === undefined ? {} : { 'price.scale': String(stored.scale) }),
  });

  test('opened before the deploy, untouched: the price is left alone', async () => {
    for (const stored of [USD, { minor: 2, currency: 'USD', scale: 6 }]) {
      const id = await planAt(stored);
      const form = { ...(await before(id, stored)), title: 'Other' };
      expect((await ask(edit(id), 'en', form)).status).toBe(303);
      expect(await priceOf(id)).toEqual(stored);
    }
  });

  // Same row, moved on by somebody else: writing the drawn amount back would now show.
  test('opened before the deploy, untouched: a price changed since by another stays changed', async () => {
    for (const [stored, moved, box] of [
      [USD, { minor: 2500, currency: 'USD' }, '25.00'],
      [
        { minor: 2, currency: 'USD', scale: 6 },
        { minor: 7, currency: 'USD', scale: 6 },
        '0.000007',
      ],
    ] as const) {
      const id = await planAt(stored);
      const form = { ...(await before(id, stored)), title: 'Other' };
      await db.plans.update(id, { price: moved });
      const stale = await ask(edit(id), 'en', form);
      expect(stale.status).toBe(409);
      const again = (await browserForm(stale.html)).entries;
      expect([again['title'], again['price']]).toEqual(['Other', box]);
      expect((await ask(edit(id), 'en', again)).status).toBe(303);
      expect(await priceOf(id)).toEqual(moved);
    }
  });

  test('opened before the deploy, changed: still minor units, as its box said', async () => {
    const id = await planAt(USD);
    const form = { ...(await before(id, USD)), price: '2500' };
    expect((await ask(edit(id), 'en', form)).status).toBe(303);
    expect(await priceOf(id)).toEqual({ minor: 2500, currency: 'USD' });
  });

  test('refused for another field, it is drawn again as the amount it means', async () => {
    const id = await planAt(USD);
    const form = { ...(await before(id, USD)), price: '2500', title: 'x'.repeat(41) };
    const refused = await ask(edit(id), 'de-DE', form);
    expect(refused.status).toBe(422);
    const again = (await browserForm(refused.html)).entries;
    expect(again['price']).toBe('25,00');
    expect((await ask(edit(id), 'de-DE', { ...again, title: 'Other' })).status).toBe(303);
    expect(await priceOf(id)).toEqual({ minor: 2500, currency: 'USD' });
  });

  // The path that made a price a hundred times too high: the refusal drew the old form's text in a
  // box that reads decimals, and the operator sent it a second time.
  test.each([
    ['en', '2,500', '19.99', '25', 2500],
    ['en', '25.00', '19.99', '25.00', 2500],
    ['de-DE', '2.500', '19,99', '25,00', 2500],
    ['en', '1e3', '19.99', '7', 700],
    ['en', '99999999999999999999', '19.99', '7', 700],
  ])(
    'opened before the deploy, %s, typed %s: refused, and the box holds the price as it is',
    async (locale, typed, shown, second, minor) => {
      const id = await planAt(USD);
      const old = { ...(await before(id, USD)), price: typed };
      const refused = await ask(edit(id), locale, old);
      expect(refused.status).toBe(422);
      expect(await priceOf(id)).toEqual(USD);
      expect(refused.html).toContain('aria-invalid="true"');
      // It names the notation of the box it is beside, never the one it refused, and in English where
      // the app has no catalog for the operator's language: this one has the framework's English alone.
      expect(refused.html).toContain(`for example ${shown}`);
      expect(refused.html).not.toContain('⟦admin.error.');
      expect(refused.html).not.toContain('expected integer');

      const again = (await browserForm(refused.html)).entries;
      expect(again['price']).toBe(shown);
      // Sent again as it stands: the price nobody typed is not a change.
      expect((await ask(edit(id), locale, { ...again, title: 'Same' })).status).toBe(303);
      expect(await priceOf(id)).toEqual(USD);

      const retry = (await browserForm((await ask(edit(id), locale, old)).html)).entries;
      expect((await ask(edit(id), locale, { ...retry, price: second })).status).toBe(303);
      expect(await priceOf(id)).toEqual({ minor, currency: 'USD' });
    },
  );

  test('a create sent without a notation takes whole minor units alone, and comes back empty', async () => {
    for (const price of ['25.00', '2,500', '0x10', '25 00']) {
      const title = `Script ${price}`;
      const form = { title, price, 'price.currency': 'USD' };
      const refused = await ask('/mf/mf_plans/new', 'en', form);
      expect([price, refused.status]).toEqual([price, 422]);
      expect(await planTitled(title)).toBeNull();
      const again = (await browserForm(refused.html)).entries;
      expect([again['title'], again['price']]).toEqual([title, '']);
    }
  });

  test('an old form that cleared an amount, refused for another field, still clears it', async () => {
    const { id } = await db.plans.insert({ title: 'Fee', price: USD, fee: USD });
    const old = {
      ...(await before(id, USD)),
      title: 'x'.repeat(41),
      fee: '',
      'fee.currency': 'USD',
    };
    const refused = await ask(edit(id), 'en', old);
    expect(refused.status).toBe(422);
    const again = (await browserForm(refused.html)).entries;
    expect(again['fee']).toBe('');
    expect((await ask(edit(id), 'en', { ...again, title: 'Fee' })).status).toBe(303);
    expect((await db.plans.where({ id }).one())?.fee).toBeNull();
  });

  test('a script that posts minor units and a currency is read as it always was', async () => {
    const form = { title: 'Script', price: '1999', 'price.currency': 'USD' };
    expect((await ask('/mf/mf_plans/new', 'en', form)).status).toBe(303);
    expect((await planTitled('Script'))?.price).toEqual(USD);
  });

  test('drawn in one locale and sent in another, it is read in the one it was typed in', async () => {
    const id = await planAt({ minor: 1999, currency: 'EUR' });
    const german = await drawn(id, 'de-DE');
    expect((await ask(edit(id), 'en', { ...german, title: 'Other' })).status).toBe(303);
    expect(await priceOf(id)).toEqual({ minor: 1999, currency: 'EUR' });

    const typed = { ...(await drawn(id, 'de-DE')), price: '1.234', title: 'x'.repeat(41) };
    const refused = await ask(edit(id), 'en', typed);
    const again = (await browserForm(refused.html)).entries;
    expect(again['price']).toBe('1.234');
    expect((await ask(edit(id), 'en', { ...again, title: 'T' })).status).toBe(303);
    expect(await priceOf(id)).toEqual({ minor: 123_400, currency: 'EUR' });
  });

  test('a server still on 33.2.0 refuses this form’s amount, and never reads 25 as 25 cents', async () => {
    const form = await drawn(await planAt(USD), 'en');
    // That version's own reading of the three posted parts, judged as it judges them.
    const read = {
      minor: numeric('25') ?? '25',
      currency: form['price.currency'],
      scale: numeric(form['price.scale'] ?? '') ?? form['price.scale'],
    };
    const row = { id: crypto.randomUUID(), title: 'Old', price: read, fee: null };
    const answer = await validateInput(plans.$schema, row);
    expect(answer.ok).toBe(false);
    expect(JSON.stringify(answer)).toContain('column.money-scale');
  });

  test('a notation nobody draws is refused as a value, not a crash', async () => {
    const id = await planAt(USD);
    const form = await drawn(id, 'en');
    for (const mark of ['en_US', '-1', '99', 'en:99', ':', 'en:6:6']) {
      const answer = await ask(edit(id), 'en', { ...form, price: '7', 'price.scale': mark });
      expect([mark, answer.status]).toEqual([mark, 422]);
      // `7` was read in a notation this box does not have: it is not left there to be read as $7.
      const box = (await browserForm(answer.html)).entries['price'];
      expect([mark, box]).toEqual([mark, mark === 'en:99' ? '7' : '19.99']);
    }
    expect(await priceOf(id)).toEqual(USD);
  });
});
