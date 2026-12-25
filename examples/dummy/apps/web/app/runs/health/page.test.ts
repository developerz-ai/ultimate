// /runs/health, rendered as a member with its two reads answered here: every chart-kit piece is
// in the page, named in the request's locale, and no label is a missing key; the window picker's
// URL reaches the read as `since`/`until`; switched off by its flag, the page is a 404 that reads
// nothing.
import { db } from '@postly/db';
import { useT } from '@postly/i18n';
import { ctxOf, runWithContext } from '@ultimat3/core';
import { applyFlagSnapshot } from '@ultimat3/flags';
import { expect, renderRoute, testStatements, unitTest } from '@ultimat3/testing';
import { DEFAULT_DEMO_MEMBER, demoActorFor } from '../../auth/demo-actor';
import { connectSite } from '../actions/connect-site';
import { runHealthEnabled } from './health-flag';
import * as page from './page';

const SITE = '00000000-0000-4000-8000-0000000000d1';
const run = (id: string, status: 'done' | 'failed' | 'running', minute: number) => ({
  id: `00000000-0000-4000-8000-00000000000${id}`,
  connectionId: SITE,
  status,
  startedAt: new Date(Date.UTC(2026, 10, 6, 9, minute)),
  eventCount: minute,
});

const DATA: page.RunHealthData = {
  runs: [run('3', 'failed', 30), run('2', 'running', 9), run('1', 'done', 1)],
  connections: [{ id: SITE, label: 'Ledger' }],
  url: 'https://example.test/runs/health',
  now: '2026-11-06T12:00:00.000Z',
};

const routeWith = (data: page.RunHealthData) => ({
  ...page,
  config: { ...page.config, load: () => Promise.resolve(data) },
});

const request = {
  url: 'https://example.test/runs/health',
  actor: demoActorFor(DEFAULT_DEMO_MEMBER),
};

unitTest(
  'the page draws the strip, the trend, the gauge, the tiles and the indicator',
  async () => {
    const t = useT();
    const view = await renderRoute(routeWith(DATA), request);
    expect(view.html.match(/<h1\b/g)).toHaveLength(1);
    expect(view.text).toContain(t('app.runs.health.heading'));
    expect(view.html).not.toContain('⟦');
    // One cell per run, each named by its connection and its whole reading.
    expect(view.html.match(/role="img" aria-label="Ledger, /g)).toHaveLength(3);
    expect(view.html).toContain('data-live="paused"');
    expect(view.html).toContain('role="meter"');
    expect(view.html).toContain('data-stat="runs-failed"');
  },
);

unitTest('no ended run: the gauge reads no data, never 0%', async () => {
  const view = await renderRoute(routeWith({ ...DATA, runs: [run('2', 'running', 9)] }), request);
  expect(view.html).toContain('aria-valuetext="No data"');
});

unitTest('the tiles carry the final figures and the island that counts them up', async () => {
  const view = await renderRoute(routeWith(DATA), request);
  // Three runs, one failed: the server frame IS the final number — script off, crawler, still page.
  expect(view.html).toMatch(/data-stat="runs-total"[^>]*>3</);
  expect(view.html).toMatch(/data-stat="runs-failed"[^>]*>1</);
  // The island is declared with the same final values, one per tile, under the page's locale.
  const props = view.html.match(/data-x-props="health-counts-1">([^<]*)</)?.[1] ?? '';
  expect(JSON.parse(props)).toEqual({
    locale: 'en',
    counts: { 'runs-total': 3, 'runs-failed': 1 },
  });
});

unitTest('the window picker offers the three presets, the default week current', async () => {
  const t = useT();
  const view = await renderRoute(routeWith(DATA), request);
  expect(view.html).toContain(`aria-label="${t('app.runs.health.range.label')}"`);
  expect(view.html).toContain('href="/runs/health?range=day"');
  expect(view.html).toContain('href="/runs/health?range=month"');
  expect(view.html).toMatch(/href="\/runs\/health" aria-current="true"/);
  expect(view.text).toContain(t('app.runs.health.range.week'));
});

/** One run of ada's org per instant, started then, on a connection made for them. */
async function insertRunsAt(...instants: readonly string[]): Promise<void> {
  const actor = demoActorFor(DEFAULT_DEMO_MEMBER);
  const orgId = String(actor.orgId);
  const site = await connectSite.as(actor, { orgId, label: 'Ledger', credential: 'x' });
  await runWithContext(ctxOf({ actor }), () =>
    db.runs.insertAll(
      instants.map((at) => ({
        orgId,
        connectionId: site.id,
        jobId: `job-${at}`,
        status: 'done' as const,
        code: null,
        startedAt: new Date(at),
      })),
    ),
  );
}

unitTest(
  'load reads the runs of the window the URL names, in the member’s zone',
  async ({ seed }) => {
    await seed('dev').pick({ ada: 'member:ada' });
    // 09:00 on the 2nd to 09:00 on the 3rd in New York is 14:00 to 14:00 UTC, half-open.
    const [first, last] = ['2026-11-02T14:00:00.000Z', '2026-11-03T13:59:59.000Z'];
    await insertRunsAt('2026-11-02T13:59:59.000Z', first, last, '2026-11-03T14:00:00.000Z');
    const { data } = await renderRoute(page, {
      ...request,
      url: 'https://example.test/runs/health?from=2026-11-02T09:00&to=2026-11-03T09:00',
    });
    expect(data.runs.map((one) => one.startedAt.toISOString())).toEqual([last, first]);
    expect(data.connections.map((one) => one.label)).toEqual(['Ledger']);
  },
);

unitTest('switched off, the route is a 404 and reads nothing', async () => {
  applyFlagSnapshot({ [runHealthEnabled.key]: { default: false } });
  try {
    using statements = await testStatements();
    await expect(renderRoute(page, request)).rejects.toMatchObject({ code: 'X_NOT_FOUND' });
    expect(statements.count()).toBe(0);
  } finally {
    applyFlagSnapshot({ [runHealthEnabled.key]: { default: true } });
  }
});
