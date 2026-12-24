/**
 * `/runs/health`: how the org's syncs are going, at a glance and on a phone. The chart kit's run-
 * health page — a `HeatStrip` of every run by connection, a `LineChart` of events per run at each
 * run's true start (`at`), a `Gauge` whose `thresholds` pick its tone, an error tile that is bad
 * when it rises (`goodWhen="down"`) — in a `Grid`. Server-rendered and not live, so the
 * `LiveIndicator` says `paused` and the page says how to see newer runs: a refresh.
 *
 * Two reads, the slice's own queries, inside the request: the newest runs of the window a
 * `TimeRangePicker` holds in the URL (links and a GET form, 0 B of script), and the connections
 * that name the strip's rows. A route never touches the database.
 */

import { useT } from '@postly/i18n';
import type { JSX } from '@solidjs/web';
import { assertCoded, useContext } from '@ultimat3/core';
import { isEnabled } from '@ultimat3/flags';
import type { KnownPermission } from '@ultimat3/policy';
import { defineRoute, island } from '@ultimat3/render';
import {
  deltaOf,
  Gauge,
  Grid,
  HeatStrip,
  LineChart,
  LiveIndicator,
  Stack,
  StatTile,
  Text,
  TimeRangePicker,
} from '@ultimat3/ui';
import { useActor } from '../../../shared/actor';
import { Layout, updateBannerIsland } from '../../layout';
import { runConnections } from '../queries/run-connections';
import { runHealth } from '../queries/run-health';
import { runHealthEnabled } from './health-flag';
import { healthRange } from './health-range';
import type { RunHealthRow } from './health-view';
import { eventTrend, failureHalves, heatRows, successPercent } from './health-view';

/**
 * The tiles' figures, counted up in the browser: wraps the grid, takes each `data-stat` number the
 * server drew over with a `CountUp`. Declared ABOVE `defineRoute` so the route can drain it;
 * `props` are the browser's keys.
 */
const Counts = island({
  src: './health-counts.island.tsx',
  props: ['locale', 'counts'],
});

/** The layout's update banner — an island of THIS route, so it is declared here. */
const Banner = updateBannerIsland('../../update-banner.island.tsx');

export interface RunHealthData {
  readonly runs: readonly RunHealthRow[];
  readonly connections: readonly { readonly id: string; readonly label: string }[];
  /** The request's URL and clock: the page re-reads the window `load` read, for its picker. */
  readonly url: string;
  readonly now: string;
}

export const config = defineRoute({
  render: 'ssr',
  // A run is not public: the coarse permission here, `runHealth`'s own `canRunRead` per row.
  policy: { permission: 'run:read' satisfies KnownPermission },
  offline: 'runtime',
  hydrate: 'idle',
  // What each earlier raise bought is in this file's `git log`.
  // measured: 121,095 B (2026-12-23; x build --target static; main built the same way: 113,849) —
  // why: the client router +4,885 B (33,981 → 38,866): a form is submitted without a page load, a
  // refused one keeps what was typed, and Back keeps an unsent draft; the health island +2,226 B,
  // which keeps what was typed, picked or focused before it mounted (`mountOver`), and the inline
  // runtime +135 B. Raised 111.5kb → 119kb.
  budget: { js: '119kb' },
  load: async ({ url }): Promise<RunHealthData> => {
    // The kill switch first: switched off, the page does not exist and neither read is sent.
    assertCoded(
      isEnabled(runHealthEnabled.key, useContext().actor),
      'X_NOT_FOUND',
      `/runs/health is switched off: the ${runHealthEnabled.key} flag answers false for this actor`,
      `applyFlagSnapshot({ '${runHealthEnabled.key}': { default: true } })   # from @ultimat3/flags`,
    );
    const { orgId, member, now } = useActor();
    const range = healthRange(url, { timeZone: member.tz, now, label: (id) => id });
    const [runs, connections] = await Promise.all([
      runHealth({ orgId, since: range.from, until: range.to }),
      runConnections({ orgId }),
    ]);
    return {
      runs,
      connections: connections.map((row) => ({ id: row.id, label: row.label })),
      url,
      now: now.toISOString(),
    };
  },
  meta: ({ t }) => ({ title: t('app.runs.health.metaTitle'), robots: { index: false } }),
});

export function Page(props: { readonly data: RunHealthData }): JSX.Element {
  const t = useT();
  const zone = useActor().member.tz;
  const range = healthRange(props.data.url, {
    timeZone: zone,
    now: new Date(props.data.now),
    label: (id) => t(`app.runs.health.range.${id}`),
  });
  const clock = new Intl.DateTimeFormat(t.locale, { timeZone: zone, timeStyle: 'short' });
  const time = (at: Date): string => clock.format(at);
  const labels = new Map(props.data.connections.map((row) => [row.id, row.label] as const));
  const count = new Intl.NumberFormat(t.locale);
  const success = successPercent(props.data.runs);
  const failures = failureHalves(props.data.runs);
  const trend = eventTrend(props.data.runs, time);
  const rows = heatRows(props.data.runs, {
    connection: (id) => labels.get(id) ?? id,
    time,
    cell: (at, status) =>
      t('app.runs.health.cell', { time: at, status: t(`app.runs.health.status.${status}`) }),
  });

  return (
    <Layout banner={Banner} here="/runs">
      <Stack gap={6}>
        <header>
          <h1>{t('app.runs.health.heading')}</h1>
          <Text as="p" tone="muted">
            {t('app.runs.health.intro')}
          </Text>
          <LiveIndicator state="paused" /> <Text tone="muted">{t('app.runs.health.snapshot')}</Text>
        </header>
        <TimeRangePicker range={range} timeZone={zone} label={t('app.runs.health.range.label')} />
        {/* 10rem: two tiles side by side on a phone, four across a monitor. */}
        <Counts
          locale={t.locale}
          counts={{ 'runs-total': props.data.runs.length, 'runs-failed': failures.newer }}
        >
          <Grid minColumn="10rem">
            <StatTile
              stat="runs-total"
              label={t('app.runs.health.total')}
              value={count.format(props.data.runs.length)}
            />
            <StatTile
              stat="runs-failed"
              label={t('app.runs.health.failed')}
              value={count.format(failures.newer)}
              delta={deltaOf(failures.newer, failures.older, { absoluteBelow: 10 })}
              goodWhen="down"
              hint={t('app.runs.health.failedHint')}
            />
            <Gauge
              label={t('app.runs.health.success')}
              value={success}
              max={100}
              target={95}
              tone="danger"
              thresholds={[
                { at: 80, tone: 'warning' },
                { at: 95, tone: 'success' },
              ]}
            />
          </Grid>
        </Counts>
        <HeatStrip label={t('app.runs.health.strip')} showCaption rows={rows} />
        <LineChart
          label={t('app.runs.health.trend')}
          showCaption
          focusable
          keys={trend.keys}
          at={trend.at}
          keyLabel={t('app.runs.health.trendKey')}
          series={[{ label: t('app.runs.health.trendSeries'), values: trend.values }]}
        />
      </Stack>
    </Layout>
  );
}
