// /runs, rendered as a member: the heading, the island the route hands a browser and every word
// that island is given. The events are not here — they arrive over a socket no server has.
import { useT } from '@postly/i18n';
import type { IslandDirective } from '@ultimat3/render';
import { expect, renderRoute, unitTest } from '@ultimat3/testing';
import { DEFAULT_DEMO_MEMBER, demoActorFor } from '../auth/demo-actor';
import { connectSite } from './actions/connect-site';
import * as page from './page';

const LEDGER = {
  id: '00000000-0000-4000-8000-0000000000d1',
  orgId: '00000000-0000-4000-8000-0000000000a1',
  label: 'Ledger',
  createdAt: new Date('2026-10-01T09:00:00.000Z'),
};

/** The route with its read answered here, for the tests that are about the markup. */
const routeWith = (rows: readonly (typeof LEDGER)[]) => ({
  ...page,
  config: {
    ...page.config,
    load: () => Promise.resolve({ connections: [...rows], url: 'https://example.test/runs' }),
  },
});

/** The console among the route's islands — the layout's update banner is the other one. */
const consoleOf = (view: { readonly islands: readonly IslandDirective[] }) =>
  view.islands.find((one) => one.props !== undefined && 'connections' in one.props);

const request = { url: 'https://example.test/runs', actor: demoActorFor(DEFAULT_DEMO_MEMBER) };

unitTest('the page renders its heading and the console’s loading shell', async () => {
  const t = useT();
  const view = await renderRoute(routeWith([LEDGER]), request);
  expect(view.html.match(/<h1\b/g)).toHaveLength(1);
  expect(view.text).toContain(t('app.runs.heading'));
  expect(view.text).toContain(t('app.runs.intro'));
  // Reachable from every `app/` page, not only by typing the URL; and the health charts from here.
  expect(view.html).toContain('href="/runs"');
  expect(view.html).toContain('href="/runs/health"');
  expect(view.text).toContain(t('app.runs.healthLink'));
  // The board is in the app's nav, header and bottom bar alike.
  expect(view.html.match(/href="\/posts\/board"/g)).toHaveLength(2);
});

unitTest('it hands the island the org’s connections and no credential', async () => {
  const view = await renderRoute(routeWith([LEDGER]), request);
  const island = consoleOf(view);
  expect(island?.props?.['connections']).toEqual([{ id: LEDGER.id, label: 'Ledger' }]);
  expect(JSON.stringify(island?.props)).not.toContain('credential":"');
  expect(island?.props?.['zone']).toBeString();
});

unitTest(
  'the filter is the console’s: one island beside the banner, and a form with no script',
  async () => {
    const view = await renderRoute(routeWith([LEDGER]), request);
    // Two islands carried their own Solid and `UiProvider` each (58,159 B for the filter alone).
    expect(view.islands).toHaveLength(2);
    expect(consoleOf(view)?.props?.['filter']).toEqual({
      from: null,
      to: null,
      labels: { legend: useT()('app.runs.created'), submit: useT()('app.runs.filter') },
    });
    // Scripting off, the server's GET form still filters.
    expect(view.html).toMatch(/<form[^>]*method="get"[^>]*action="\/runs"/);
    expect(view.html).toContain('name="from"');
  },
);

unitTest('every label the island shows is a catalog string, in the request’s locale', async () => {
  const t = useT();
  const view = await renderRoute(routeWith([]), request);
  const island = consoleOf(view);
  const labels = JSON.stringify(island?.props?.['labels']);
  // A key the catalog lacks renders ⟦key⟧: one missing label would show here.
  expect(labels).not.toContain('⟦');
  expect(labels).toContain(t('app.runs.state.awaiting'));
  expect(labels).toContain(t('app.runs.kind.prompt'));
  expect(labels).toContain(t('app.runs.fault.start'));
  // The island interpolates `{count}` itself, so what it is handed is the TEMPLATE — `t.raw`,
  // never `t()`, which renders the placeholder.
  expect(labels).toContain(t.raw('app.runs.accounts_other') ?? '');
  expect(labels).toContain(t('app.runs.busy'));
  expect(labels).toContain(t('app.runs.usage.navigations'));
});

unitTest('it declares its metadata, its policy and what it costs', async () => {
  const t = useT();
  const view = await renderRoute(routeWith([]), request);
  expect(view.meta.title).toBe(t('app.runs.metaTitle'));
  expect(view.meta.robots).toEqual({ index: false });
  expect(page.config.render).toBe('ssr');
  expect(page.config.policy).toEqual({ permission: 'run:read' });
  expect(page.config.offline).toBe('runtime');
  expect(page.config.hydrate).toBe('idle');
});

unitTest('load reads the acting org’s connections, and no other org’s', async ({ seed }) => {
  await seed('dev').pick({ ada: 'member:ada', mara: 'member:mara' });
  const [ada, mara] = [demoActorFor('ada'), demoActorFor('mara')];
  for (const [actor, label] of [
    [ada, 'Ledger'],
    [mara, 'Tinta books'],
  ] as const) {
    await connectSite.as(actor, { orgId: String(actor.orgId), label, credential: 'x' });
  }
  // The real route: its own `load`, calling the query on the server as the member who asked.
  const labelsFor = async (actor: typeof ada) =>
    (await renderRoute(page, { url: request.url, actor })).data.connections.map((row) => row.label);
  expect(await labelsFor(ada)).toEqual(['Ledger']);
  expect(await labelsFor(mara)).toEqual(['Tinta books']);
});
