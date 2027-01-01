/**
 * The run console. The events are LIVE — they arrive over the sync node's socket as the job
 * writes them — so the page renders none of them: it renders what the server knows (the org's
 * connections, every label) and the island's loading shell, and `run-console.island.tsx` takes
 * over once a browser has booted it.
 *
 * `render: 'ssr'`: the one read here is the connection list, resolved in `load` by the slice's own
 * query before the document is written — nothing on this page waits long enough to be a `<Hole>`.
 * A route never touches the database.
 */

import { useT } from '@postly/i18n';
import type { JSX } from '@solidjs/web';
import { catalogSubset } from '@ultimat3/i18n/subset';
import type { KnownPermission } from '@ultimat3/policy';
import { defineRoute, island } from '@ultimat3/render';
import { Link, Skeleton, Text, Tree, uiCatalog } from '@ultimat3/ui';
import { useActor } from '../../shared/actor';
import { Layout, updateBannerIsland } from '../layout';
import { useViewer } from '../viewer-context';
import {
  connectionsByDay,
  createdOn,
  createdRange,
  dayHref,
  withinCreated,
} from './connection-filter';
import { CreatedFilter, type CreatedFilterProps } from './created-filter';
import { runConnections } from './queries/run-connections';
import type { RunConsoleLabels } from './run-console.island';
import styles from './run-console.module.scss';

/**
 * Declared ABOVE `defineRoute` so the route can drain it. `props` are the browser's keys. The
 * "created between" filter rides in it (`filter`): one island, so one Solid on the page.
 */
const Console = island({
  src: './run-console.island.tsx',
  props: ['orgId', 'locale', 'zone', 'connections', 'labels', 'ui', 'filter'],
});

/** The layout's update banner — an island of THIS route, so it is declared here. */
const Banner = updateBannerIsland('../update-banner.island.tsx');

export const config = defineRoute({
  render: 'ssr',
  /**
   * A run is not public, and the route has to say so: a page declaring no `policy` is registered
   * `auth: 'public'`. The coarse permission only; `liveRunEvents`' own `canRunRead` still decides
   * the org, per subscriber, on every row.
   */
  policy: { permission: 'run:read' satisfies KnownPermission },
  offline: 'runtime',
  hydrate: 'idle',
  // What each earlier raise bought is in this file's `git log`.
  // measured: 310,980 B (2026-12-30; x build --target static) — why: the client router +592 B: a
  // stylesheet or a script that does not answer ends a navigation in a full load, where it held it open
  // for good. Raised 303.5kb → 303.8kb.
  // measured: 311,104 B (2026-12-31, the same way) — why: the client router +124 B: the scripts of a
  // page that was left no longer run in the next one. Raised 303.8kb → 303.9kb.
  // measured: 312,635 B (2027-01-01, the same way; main: 311,092) — why: Solid 2.0.6 +880 B; a run's
  // stream ends with the page that reads it, +591 B; the client router gives up a visit still on its way
  // then, +72 B. Raised 303.9kb → 305.4kb.
  budget: { js: '305.4kb' },
  // The URL rides along: the "created between" filter is read off it, in the member's zone.
  load: async ({ url }) => ({
    connections: await runConnections({ orgId: useActor().orgId }),
    url,
  }),
  meta: ({ t }) => ({ title: t('app.runs.metaTitle'), robots: { index: false } }),
});

type RunsData = {
  readonly connections: Awaited<ReturnType<typeof runConnections>>;
  readonly url: string;
};

/** Every word the island shows, translated here: a catalog cannot cross the wire. */
const consoleLabels = (t: ReturnType<typeof useT>): RunConsoleLabels => ({
  states: {
    pending: t('app.runs.state.pending'),
    streaming: t('app.runs.state.streaming'),
    awaiting: t('app.runs.state.awaiting'),
    failed: t('app.runs.state.failed'),
    done: t('app.runs.state.done'),
  },
  kinds: {
    prompt: t('app.runs.kind.prompt'),
    answered: t('app.runs.kind.answered'),
    navigated: t('app.runs.kind.navigated'),
    extracted: t('app.runs.kind.extracted'),
    done: t('app.runs.kind.done'),
    failed: t('app.runs.kind.failed'),
  },
  busy: t('app.runs.busy'),
  usage: {
    heading: t('app.runs.usage.heading'),
    browser: t('app.runs.usage.browser'),
    navigations: t('app.runs.usage.navigations'),
    requests: t('app.runs.usage.requests'),
    bytes: t('app.runs.usage.bytes'),
    prompts: t('app.runs.usage.prompts'),
    raw: t('app.runs.usage.raw'),
  },
  events: t('app.runs.events'),
  accounts: catalogSubset(t, ['app.runs.accounts']),
  output: t('app.runs.output'),
  log: t('app.runs.log'),
  resize: t('app.runs.resize'),
  connection: t('app.runs.connection'),
  start: t('app.runs.start'),
  cancel: t('app.runs.cancel'),
  idle: t('app.runs.idle'),
  connectHeading: t('app.runs.connect.heading'),
  connectName: t('app.runs.connect.name'),
  connectCredential: t('app.runs.connect.credential'),
  connectSubmit: t('app.runs.connect.submit'),
  promptLabel: t('app.runs.prompt.label'),
  promptSubmit: t('app.runs.prompt.submit'),
  faults: {
    connect: t('app.runs.fault.connect'),
    start: t('app.runs.fault.start'),
    answer: t('app.runs.fault.answer'),
    cancel: t('app.runs.fault.cancel'),
  },
});

export function Page(props: { readonly data: RunsData }): JSX.Element {
  const t = useT();
  const actor = useActor();
  const viewer = useViewer();
  const range = createdRange(props.data.url);
  const shown = withinCreated(props.data.connections, range, viewer.zone);
  const dayOf = new Map(shown.map((row) => [row.id, createdOn(row, viewer.zone)]));
  const filter: CreatedFilterProps = {
    from: range.from ?? null,
    to: range.to ?? null,
    labels: { legend: t('app.runs.created'), submit: t('app.runs.filter') },
  };

  return (
    <Layout banner={Banner} here="/runs">
      <div class={styles.page}>
        <h1>{t('app.runs.heading')}</h1>
        <Text as="p" tone="muted">
          {t('app.runs.intro')}
        </Text>
        {/* How the org's runs have gone over a window, as charts: a page of its own, 0 B of script. */}
        <Link href="/runs/health">{t('app.runs.healthLink')}</Link>
        {/*
          The connections by the day they were made: `<details>` and links, 0 B of script. A leaf
          filters the page to its day; the open branch is the day the filter already shows.
        */}
        <Tree
          label={t('app.runs.connection')}
          nodes={connectionsByDay(shown, viewer.zone, t.locale)}
          open={range.from !== undefined && range.from === range.to ? [`day:${range.from}`] : []}
          hrefFor={(node) => {
            const day = dayOf.get(node.id);
            return day === undefined ? '/runs' : dayHref(day);
          }}
        />
        {/* The island's wrapper; the server fills it with the filter, then the loading state. */}
        <Console
          orgId={actor.orgId}
          locale={t.locale}
          zone={viewer.zone}
          connections={shown.map((row) => ({ id: row.id, label: row.label }))}
          labels={consoleLabels(t)}
          ui={uiCatalog(t)}
          filter={filter}
        >
          {/* A GET form of two native date inputs, which filters with scripting off. */}
          <CreatedFilter {...filter} />
          <Skeleton lines={3} />
        </Console>
      </div>
    </Layout>
  );
}
