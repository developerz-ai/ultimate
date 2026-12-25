// The words each generated dashboard reads, with the dashboard that reads them: an app gets the one
// it was scaffolded with. Written once for both, thirteen of them were keys `x i18n check` listed as
// "never used" in every new app, the day its author first ran it.

import { catalogJson } from './catalog-json';
import { catalogPath } from './locales';
import type { GeneratedFile } from './naming';

const SHARED = {
  'app.dashboard.title': 'Dashboard',
  'app.dashboard.description': 'Your workspace.',
  'app.dashboard.subtitle': 'What this app looks like from above.',
};

/** `--example`: the seeded posts, counted, charted and listed. */
const EXAMPLE = {
  // The sidebar's link to them, which `--no-example` has no page for.
  'shell.nav.posts': 'Posts',
  'app.dashboard.statTotal': 'Posts',
  'app.dashboard.hintTotal': 'in the seeded org',
  'app.dashboard.statWeek': 'Created this week',
  'app.dashboard.hintVsPriorWeek': 'vs the week before',
  'app.dashboard.statToday': 'Created today',
  'app.dashboard.hintToday': 'so far, UTC',
  'app.dashboard.chartTitle': 'Posts per day',
  'app.dashboard.chartRange': 'Per UTC day, over the window you pick',
  'app.dashboard.rangeLabel': 'Chart window',
  'app.dashboard.rangeWeek': 'Last 7 days',
  'app.dashboard.rangeFortnight': 'Last 14 days',
  'app.dashboard.rangeMonth': 'Last 30 days',
  'app.dashboard.chartLabel': 'Posts created per day over the chosen window',
  'app.dashboard.tableTitle': 'Latest posts',
  'app.dashboard.tableCaption': 'The ten newest posts',
  'app.dashboard.columnTitle': 'Title',
  'app.dashboard.columnCreated': 'Created',
  'app.dashboard.emptyTitle': 'No posts yet',
  'app.dashboard.statPaid': 'Paid posts',
  'app.dashboard.hintPaid': 'priced above zero',
  'app.dashboard.chartKey': 'Day',
  'app.dashboard.chartSeries': 'Posts',
  'app.dashboard.mixTitle': 'Free and paid',
  'app.dashboard.mixLabel': 'Posts by price, free against paid',
  'app.dashboard.mixFree': 'Free',
  'app.dashboard.mixPaid': 'Paid',
  'app.dashboard.mixTotal': 'posts',
  'app.dashboard.mixKey': 'Price',
  'app.dashboard.gaugeLabel': 'Created this week, of all posts',
  'app.dashboard.columnPrice': 'Price',
};

/** `--no-example`: what the framework itself knows of an app with no entity. */
const BARE = {
  'app.dashboard.statRoutes': 'Routes',
  'app.dashboard.hintRoutes': 'registered at boot',
  'app.dashboard.statLocales': 'Locales',
  'app.dashboard.hintLocales': 'in the catalog',
  'app.dashboard.statRoles': 'Roles',
  'app.dashboard.hintRoles': 'declared in shared/roles.ts',
  'app.dashboard.statVersion': 'Ultimate',
  'app.dashboard.hintVersion': 'framework version',
  'app.dashboard.routesTitle': 'Route table',
  'app.dashboard.routesCaption': 'Every route this app registers',
  'app.dashboard.columnPath': 'Path',
  'app.dashboard.columnSurface': 'Surface',
  'app.dashboard.columnRender': 'Render',
};

/** Merged into the app's one catalog file, as a resource's keys are (`merge: 'json'`). */
export const dashboardCatalogFile = (example: boolean): GeneratedFile => ({
  path: catalogPath('en'),
  contents: catalogJson({ ...SHARED, ...(example ? EXAMPLE : BARE) }),
  merge: 'json',
});
