/**
 * Preferences. `ssr` because the values on screen are the acting member's own row: there is
 * nothing here to cache and nothing to stream — one render, per request, behind the route's gate.
 *
 * All four pickers write to the **member row**, not to localStorage. That is what makes the digest
 * email, the admin dashboard and a future mobile client agree with this screen. The server renders
 * what is SAVED; `settings.island.tsx` is the editor, and it is the only module this route ships.
 */

import type { AppTheme } from '@postly/domain';
import { SUPPORTED_LOCALES, SUPPORTED_ZONES, THEMES } from '@postly/domain';
import { useT } from '@postly/i18n';
import type { JSX } from '@solidjs/web';
import type { KnownPermission } from '@ultimat3/policy';
import { defineRoute, island } from '@ultimat3/render';
import { DateTime, DescriptionList, Stack, Text, uiCatalog } from '@ultimat3/ui';
import { useActor, useCan } from '../../shared/actor';
import { Layout, updateBannerIsland } from '../layout';
import { INVITES_PATH } from '../orgs/invite-link';
import styles from './page.module.scss';

/**
 * The page's one island, declared ABOVE `defineRoute` so the route can drain it. `props` are the
 * exact keys the browser gets — JSON, already translated. `hydrate` is stated on the route below
 * rather than derived, because a settings form that waits for a click is a form whose first click
 * is spent waking it up.
 */
const Preferences = island({
  src: './settings.island.tsx',
  props: [
    'nowIso',
    'locale',
    'timezone',
    'theme',
    'digestOptIn',
    'locales',
    'timezones',
    'themes',
    'labels',
    'ui',
  ],
});

/** The layout's update banner — an island of THIS route, so it is declared here. */
const Banner = updateBannerIsland('../update-banner.island.tsx');

export const config = defineRoute({
  render: 'ssr',
  /**
   * A `RouteGuard` is a PERMISSION and not a `Policy` (`packages/render/src/route.ts`): render
   * only needs to know the route has a gate, so that evaluation stays in one place. `member:self`
   * is the same grant `savePreferences` gates on; the row-level half, "your own member row",
   * stays in `memberSelf` where the action evaluates it.
   */
  policy: { permission: 'member:self' satisfies KnownPermission },
  /** Never precached: this document is one member's own row, and a shared cache entry is a leak. */
  offline: 'runtime',
  hydrate: 'idle',
  // Fetched on hover as well as on click: this page's GET only renders — it records nothing, so a
  // guess that never becomes a visit costs one read. The server refuses a prefetch of any page
  // that does not say this (`@ultimat3/http`'s navigation gate).
  navigation: 'prefetch',
  // What each earlier raise bought is in this file's `git log`.
  // measured: 149,968 B (2026-12-23; x build --target static; main built the same way: 142,554) —
  // why: the client router +4,885 B (33,981 → 38,866): a form is submitted without a page load, a
  // refused one keeps what was typed, and Back keeps an unsent draft; the settings island +2,394 B,
  // which keeps what was typed, picked or focused before it mounted (`mountOver`), and the inline
  // runtime +135 B. Raised 140kb → 147kb.
  budget: { js: '147kb' },
  meta: ({ t }) => ({ title: t('app.settings.metaTitle'), robots: { index: false } }),
});

export function Page(): JSX.Element {
  const t = useT();
  const actor = useActor();
  const member = actor.member;

  /** Identifiers, not prose: a zone and a BCP-47 tag are the same in every locale. */
  const identity = (value: string): { value: string; label: string } => ({ value, label: value });

  /**
   * A zone as the searchable list shows it: the city to read, its region to group by, the whole
   * IANA id beside it — and posted. Still identifiers, so no `t()`: `Europe/Madrid` is `Madrid`
   * under `Europe` in every locale.
   */
  const zoneOption = (zone: string) => {
    const [region = '', ...rest] = zone.split('/');
    const city = rest.join('/').replaceAll('_', ' ');
    return city === ''
      ? { value: zone, label: zone }
      : { value: zone, label: city, group: region, description: zone, keywords: [zone] };
  };

  /**
   * Every theme's label, resolved once. A record over `AppTheme` rather than a ternary at each of
   * the two call sites: adding a fourth theme is a compile error here instead of a silent gap.
   * Written out as three literal calls because `x i18n check` reads the SOURCE: a key reached
   * only through a lookup — the translator handed `KEYS[value]` — lands on the audit's `unused`
   * list, which is its "safe to delete" half. All three were on it while this file used one.
   */
  const themeLabel: Record<AppTheme, string> = {
    system: t('app.settings.themeSystem'),
    light: t('app.settings.themeLight'),
    dark: t('app.settings.themeDark'),
  };

  return (
    <Layout banner={Banner} here="/settings">
      <Stack gap={6} class={styles.page}>
        <header>
          <h1>{t('app.settings.heading')}</h1>
          {/* A `select` family: one sentence per role, so each locale words its own grammar. */}
          <Text>{t('app.settings.role', { select: member.role, org: actor.org.name })}</Text>
          <Text tone="muted">{t('app.settings.intro')}</Text>
          {useCan('org:invite') ? <a href={INVITES_PATH}>{t('orgs.invites.link')}</a> : null}
        </header>

        <div class={styles.editor}>
          <Preferences
            nowIso={actor.now.toISOString()}
            locale={member.locale}
            timezone={member.tz}
            theme={member.theme}
            digestOptIn={member.digestOptIn}
            locales={SUPPORTED_LOCALES.map(identity)}
            timezones={SUPPORTED_ZONES.map(zoneOption)}
            themes={THEMES.map((value) => ({ value, label: themeLabel[value] }))}
            labels={{
              locale: t('app.settings.localeLabel'),
              localeHelp: t('app.settings.localeHelp'),
              timezone: t('app.settings.timezoneLabel'),
              timezoneHelp: t('app.settings.timezoneHelp'),
              theme: t('app.settings.themeLabel'),
              digest: t('app.settings.digestLabel'),
              digestHelp: t('app.settings.digestHelp'),
              save: t('common.save'),
              saved: t('common.saved'),
              retry: t('common.retry'),
              push: t('app.settings.pushLabel'),
              pushOn: t('app.settings.pushOn'),
              pushDenied: t('app.settings.pushDenied'),
              pushUnavailable: t('app.settings.pushUnavailable'),
            }}
            ui={uiCatalog(t)}
          >
            {/*
              The island's shell: what the SERVER knows, which is the saved row. It is on screen
              before the chunk loads and it is what a member with no JavaScript reads — `app/` is
              the surface that assumes a browser (a 14 kB JS baseline), so the editing half is the
              island's and this half never pretends to be a form.
            */}
            <DescriptionList
              class={styles.summary}
              items={[
                { term: t('app.settings.localeLabel'), detail: member.locale },
                {
                  term: t('app.settings.timezoneLabel'),
                  detail: [
                    `${member.tz} — `,
                    <DateTime
                      value={actor.now}
                      timeZone={member.tz}
                      dateStyle="long"
                      timeStyle="short"
                    />,
                  ],
                },
                { term: t('app.settings.themeLabel'), detail: themeLabel[member.theme] },
              ]}
            />
          </Preferences>
        </div>
      </Stack>
    </Layout>
  );
}
