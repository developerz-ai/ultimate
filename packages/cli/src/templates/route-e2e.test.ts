// The offline test `x g route` writes, run over a browser made of objects: which answers it takes for
// the page it was written for, and which for the app's offline document. The generated text runs as it
// is written; Chrome under the same three configs is `x test e2e` in a new app.

import { describe, expect, test } from 'bun:test';
import type { AppConfigInput } from '@ultimat3/core';
import { defineConfig } from '@ultimat3/core';
import { type RouteE2eOptions, routeE2eTest } from './route-e2e';

/** One document: where its canonical link points, and its `h1`; an error page has no link. */
interface Doc {
  readonly at: string | null;
  readonly heading?: string;
}

const OWN: Doc = { at: 'https://notes.example/feed', heading: 'app.feed.title' };
const OFFLINE: Doc = { at: 'https://notes.example/offline', heading: 'You are offline' };
const FAILED: Doc = { at: null, heading: 'Server error' };
const BLANK: Doc = { at: null };

const colors = { themeColor: '#000000', backgroundColor: '#000000' };
const pwa = (personalPages?: 'last-member'): AppConfigInput => ({
  name: 'notes',
  pwa: {
    enabled: true,
    name: 'Notes',
    colors: { light: colors, dark: colors },
    offline: { fallback: '/offline', ...(personalPages === undefined ? {} : { personalPages }) },
  },
});

interface Visit {
  readonly config: AppConfigInput;
  /** What the first visit shows, and what one with no network does. */
  readonly online: Doc;
  readonly offline: Doc;
  /** Whether the worker holds the page. */
  readonly held?: boolean;
}

/** The generated test's own body, run: how far it came, or the assertion it ended on. */
const run = async (options: Partial<RouteE2eOptions>, visit: Visit): Promise<string[]> => {
  const source = routeE2eTest({
    surface: 'app',
    path: 'feed',
    url: 'feed',
    catalogModule: '@notes/i18n',
    ...options,
  });
  const script = new Bun.Transpiler({ loader: 'ts' })
    .transformSync(source)
    .replace(/^import .*$/gm, '');
  const steps: string[] = [];
  // Blank until something navigates, as a tab is.
  let doc = BLANK;
  let cut = false;
  const show = (step: 'goto' | 'reload') => async (): Promise<void> => {
    steps.push(step);
    doc = cut ? visit.offline : visit.online;
  };
  const fixtures = {
    page: {
      goto: show('goto'),
      reload: show('reload'),
      evaluate: async (read: () => unknown) => await read(),
      waitForServiceWorker: async () => void steps.push('worker'),
    },
    offline: async () => {
      cut = true;
      steps.push('offline');
    },
  };
  const globals = {
    config: visit.config,
    defineConfig,
    expect,
    useT: () => (key: string) => key,
    document: {
      querySelector: (selector: string) =>
        selector === 'h1'
          ? doc.heading === undefined
            ? null
            : { textContent: doc.heading }
          : doc.at === null
            ? null
            : { href: doc.at },
    },
    cookieStore: { set: async () => steps.push('nobody') },
    location: { href: 'https://notes.example/feed' },
    caches: { match: async () => (visit.held === false ? undefined : {}) },
    // The wait for the worker's copy, over at once: the 50 turns are the browser's.
    setTimeout: (done: () => void) => done(),
  };
  let body: ((given: typeof fixtures) => Promise<void>) | undefined;
  const e2eTest = (_name: string, given: typeof body): void => {
    body = given;
  };
  new Function(...Object.keys(globals), 'e2eTest', script)(...Object.values(globals), e2eTest);
  await body?.(fixtures);
  return steps;
};

const refused = (...given: Parameters<typeof run>): Promise<boolean> =>
  run(...given).then(
    () => false,
    () => true,
  );

describe('unit · what the generated offline test takes for the page', () => {
  const site = { surface: 'site' } as const;
  const config = pwa();

  test.each([
    [
      'a page on app/ and the offline document',
      {},
      { config, online: OWN, offline: OFFLINE },
      ['goto', 'worker', 'offline', 'goto'],
    ],
    [
      "a page on app/ and its last member's copy",
      {},
      { config: pwa('last-member'), online: OWN, offline: OWN },
      ['goto', 'worker', 'offline', 'goto'],
    ],
    [
      'a page on site/ and itself',
      site,
      { config, online: OWN, offline: OWN },
      ['goto', 'nobody', 'goto', 'worker', 'offline', 'reload'],
    ],
  ] as const)('%s', async (_name, options, visit, steps) => {
    // In this order: a network cut before the worker is in control leaves it nothing to answer with,
    // and a page nobody asks for again after the cut still shows what the network answered.
    expect(await run(options, visit)).toEqual([...steps]);
  });

  // An app that says nothing about `pwa` has no service worker: waiting for one is a red test about
  // a promise the app does not make. Built by `defineConfig` or by hand, as the loader takes both.
  test.each([
    ['defineConfig', defineConfig({ name: 'notes' })],
    ['an object', { name: 'notes' }],
  ])('an app without `pwa`, its config %s: the page alone', async (_name, bare) => {
    for (const options of [{}, site]) {
      const visit = { config: bare as AppConfigInput, online: OWN, offline: BLANK };
      expect(await run(options, visit)).not.toContain('worker');
      expect(await refused(options, { ...visit, online: FAILED })).toBe(true);
    }
  });

  test.each([
    ['an error page', FAILED],
    ['no heading at all', BLANK],
    ['another page', { ...OWN, at: 'https://notes.example/auth/sign-in' }],
    ['the address with another heading', { ...OWN, heading: 'Sign in' }],
  ])('a first visit that shows %s is red', async (_name, online) => {
    for (const options of [{}, site]) {
      // The same thing online and offline is not enough: it was green over a page with no heading.
      expect(await refused(options, { config, online, offline: online })).toBe(true);
    }
  });

  test.each([
    ['an error page', FAILED],
    ['nothing', BLANK],
    ['some other page', { at: 'https://notes.example/pricing', heading: 'Pricing' }],
  ])('offline, %s is no answer under any config', async (_name, offline) => {
    expect(await refused({}, { config, online: OWN, offline })).toBe(true);
    expect(await refused({}, { config: pwa('last-member'), online: OWN, offline })).toBe(true);
    expect(await refused(site, { config, online: OWN, offline })).toBe(true);
  });

  test('offline, one of the two answers is right, whichever the config says', async () => {
    expect(await refused({}, { config, online: OWN, offline: OWN })).toBe(true);
    const keeps = { config: pwa('last-member'), online: OWN };
    expect(await refused({}, { ...keeps, offline: OFFLINE })).toBe(true);
    expect(await refused({}, { ...keeps, offline: OWN, held: false })).toBe(true);
    expect(await refused(site, { config, online: OWN, offline: OFFLINE })).toBe(true);
    expect(await refused(site, { config, online: OWN, offline: OWN, held: false })).toBe(true);
  });

  // An app with no `@<app>/i18n` has no catalog a test could read the heading in: the address alone.
  test('an app with no catalog module is held by the page’s own address', async () => {
    const plain = { catalogModule: undefined };
    const visit = { config, online: { ...OWN, heading: 'Feed' }, offline: OFFLINE };
    expect(await run(plain, visit)).toEqual(['goto', 'worker', 'offline', 'goto']);
    expect(await refused(plain, { ...visit, online: FAILED })).toBe(true);
    expect(routeE2eTest({ surface: 'app', path: 'feed', url: 'feed', ...plain })).not.toContain(
      'useT',
    );
  });
});

describe('unit · the generated offline test, as text', () => {
  const written = (path: string, surface: 'site' | 'app'): string =>
    routeE2eTest({ surface, path, url: path, catalogModule: '@notes/i18n' });

  test('app.config is reached from the folder the test lands in', () => {
    expect(written('feed', 'app')).toContain("from '../../../../app.config';");
    expect(written('blog/[slug]', 'site')).toContain("from '../../../../../app.config';");
  });

  test('a page on site/ is asked for as nobody, one on app/ as whoever is there', () => {
    expect(written('pricing', 'site')).toContain("cookieStore.set('notes_dev_role', 'nobody')");
    expect(written('feed', 'app')).not.toContain('cookieStore');
  });
});
