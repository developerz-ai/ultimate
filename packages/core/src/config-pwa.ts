// Single responsibility: the `pwa` block of `app.config.ts` — what an app must say before a
// browser will offer to install it, and the boot-time refusal when it has not.
//
// SPLIT OUT OF `config.ts` because that file reached its 500-line ceiling, and this is the seam
// that costs nothing to cross: `enabled` turns four other requirements on, so the shape, the screen
// and the remedy are one subject. `config.ts` keeps the one call.
//
// WHY THE SCREEN IS HERE AND NOT AT EMIT. `@ultimat3/pwa`'s `generateWebManifest` refuses a blank
// title too, and that refusal arrives at `x build` — which is the wrong moment: an agent that ran
// `x dev`, saw a served app and shipped it would meet the missing title in CI. Two checks, two
// subjects (a config file, and a function argument a library caller supplies directly).

import { booleanIssue } from './config-shape';
import { describeValue } from './error-render';

/** The block's three switches, each refused unless a boolean. */
const PWA_SWITCHES = ['enabled', 'backgroundSync', 'push'] as const;

/**
 * `installPrompt` was removed 2026-08, same rule: `@ultimat3/pwa`'s `installController` is
 * real and complete, nothing ever threaded the flag into it, and both tracked apps plus every
 * scaffolded app set a switch with no wire. Call the controller from your own affordance instead.
 */
/**
 * What the service worker needs that no route can say for itself.
 *
 * `fallback` is the document a navigation gets when the network is gone and the cache has no
 * answer — the one thing an offline app cannot do without, and the reason this block replaced a
 * bare `offline: OfflineStrategy`. That key was an app-wide DEFAULT for a field `defineRoute`
 * makes **required** on every route (`route.ts` refuses a route without one), so it defaulted
 * nothing, was read by nobody, and could not be given a reader without inventing a meaning for it
 * (#390).
 *
 * The other three are `@ultimat3/pwa`'s `OfflineConfig` verbatim, and each is read by the emitter
 * that builds `sw.js`: a placeholder image, a placeholder font, and the request patterns that must
 * never be answered from a cache — auth and payments, where a stale 200 is worse than a failure.
 */
export interface PwaOfflineConfig {
  /** Absolute route path of the offline document, e.g. `/offline`. Required once `enabled`. */
  readonly fallback: string | null;
  readonly image: string | null;
  readonly font: string | null;
  readonly neverCache: readonly string[];
  /**
   * A page rendered for someone (a policy, a `stream`, a `no-store`/`private` cache). `'never'`
   * (default): not cached anywhere, its route `network-only`. `'last-member'`: kept offline for the
   * most recent member only — declare it only with a sign-out that clears it (`clear-pages`).
   */
  readonly personalPages: 'never' | 'last-member';
}

/**
 * Web Push's one piece of configuration that is not a secret. The KEYS are not here: both halves
 * of the VAPID pair are environment variables (`ULTIMATE_VAPID_PUBLIC_KEY`,
 * `ULTIMATE_VAPID_PRIVATE_KEY`, sealed together by `x vapid create`), because a public key in
 * committed config and a private key per deploy are two places that can disagree — and the
 * disagreement is a 403 from every push service on every send.
 */
export interface PwaVapidConfig {
  /**
   * `mailto:` or an `https:` URL: who a push service writes to about this server (RFC 8292 §2.1).
   * Every service requires it; Apple's refuses a token without one.
   */
  readonly subject: string;
  /**
   * Push services this app sends to BEYOND the built-in ones (`@ultimat3/pwa`'s
   * `PUSH_SERVICE_HOSTS`: FCM, Mozilla, Apple, WNS). Host names, each admitting its subdomains —
   * a self-hosted autopush, a test's stub. An endpoint on any other host is refused when it is
   * stored and never dialled (`X_PWA_PUSH_HOST_UNLISTED`): it came from a request body.
   */
  readonly pushHosts?: readonly string[];
}

export interface PwaConfig {
  readonly enabled: boolean;
  readonly offline: PwaOfflineConfig;
  readonly backgroundSync: boolean;
  /**
   * Web Push: the `push` and `notificationclick` handlers in `sw.js`, the subscription runtime the
   * boot installs, and `<meta name="x-push-key">` on every document. Requires `vapid`.
   */
  readonly push: boolean;
  /** Required once `push` is true, refused while it is false (a key with no reader). */
  readonly vapid?: PwaVapidConfig;
  /**
   * The install title, and the one manifest member nothing can derive. `AppConfig.name` is a slug
   * (`^[a-z][a-z0-9-]{1,63}$`) and an install prompt shows a person a title, so `ledger-demo` is
   * the wrong answer rather than a rough one. Required once `enabled` is true; `''` is what a
   * disabled block resolves to.
   */
  readonly name: string;
  /**
   * `theme_color` and `background_color`, per scheme. Required once `enabled` is true, and
   * `undefined` otherwise — never a colour the framework picked. There is no defensible default:
   * an install splash painted in a colour nobody chose is a wrong-looking app that boots, which is
   * worse than a boot that names the four values it needs.
   */
  readonly colors: PwaColors | undefined;
  /**
   * The manifest `id`: one installed app across every locale's manifest. Absent, the scope (`/`),
   * which is what a browser computes from the default locale's `start_url` anyway.
   */
  readonly id?: string;
  /**
   * Where an installed app opens, e.g. `/panel`: the DEFAULT locale's path, spelled in its own by
   * each locale's manifest. Absent, that locale's home.
   */
  readonly startUrl?: string;
  /** The pages an installed app shows in its own window, by path prefix. Absent, all of them (`/`). */
  readonly scope?: string;
  /**
   * Icons the app drew, in place of the generated ones of the same `purpose`: a launcher that cuts a
   * circle wants another picture than one that cuts nothing. A purpose not named here is generated
   * from `apps/web/site/icon.png` as before. `src` under `/assets/` is a file of the site's.
   */
  readonly icons?: readonly PwaImage[];
  /** The install sheet's description. One string, or one per locale (`{ 'es-co': …, en: … }`). */
  readonly description?: PwaText;
  /** `categories`, e.g. `['business', 'productivity']` — W3C's list is a hint, not an enum. */
  readonly categories?: readonly string[];
  /** Home-screen shortcuts. `url` is the DEFAULT locale's path; each manifest spells it in its own. */
  readonly shortcuts?: readonly PwaShortcut[];
  /** Chrome's richer install sheet. `src` may differ per locale — a screenshot shows copy. */
  readonly screenshots?: readonly PwaScreenshot[];
}

/**
 * Manifest text, per locale where it is read: a string is every locale's, a record is keyed by
 * locale tag and falls back to the default locale's entry. Each locale gets its own manifest
 * (`/manifest.webmanifest`, `/en/manifest.webmanifest`), so each speaks its own language.
 */
export type PwaText = string | Readonly<Record<string, string>>;

export interface PwaImage {
  /** Absolute path, e.g. `/assets/shortcut-panel.png`. */
  readonly src: string;
  readonly sizes: string;
  readonly type: string;
  readonly purpose?: 'any' | 'maskable' | 'monochrome';
}

export interface PwaShortcut {
  readonly name: PwaText;
  readonly shortName?: PwaText;
  readonly description?: PwaText;
  /** The default locale's absolute path (`/panel`); the `en` manifest names `/en/panel`. */
  readonly url: string;
  readonly icons?: readonly PwaImage[];
}

export interface PwaScreenshot {
  /** Absolute path, or one per locale. */
  readonly src: PwaText;
  readonly sizes: string;
  readonly type: string;
  readonly formFactor?: 'narrow' | 'wide';
  readonly label?: PwaText;
}

/**
 * The install chrome's two colours for one scheme, as CSS colour strings.
 *
 * THE ONE PLACE IN `app.config.ts` A RAW COLOUR IS LEGAL (`theme.tokens`, the other, was deleted in
 * 25.0.0 — the theme is `defineTheme` in `@ultimat3/ui`), because a browser paints the install splash and the address bar
 * from these before a single stylesheet has loaded, so there is no token to resolve them against
 * and no component anywhere in the loop.
 */
export interface PwaSchemeColors {
  readonly themeColor: string;
  readonly backgroundColor: string;
}

/**
 * Both schemes, because a web manifest carries exactly one `theme_color` and `<head>` carries a
 * media-scoped `<meta name="theme-color">` per scheme. One value would make the dark answer the
 * light one's, on the surface a reader sees before the app has painted anything.
 */
export interface PwaColors {
  readonly light: PwaSchemeColors;
  readonly dark: PwaSchemeColors;
}

/**
 * The two schemes and the two colours `validate` screens, for `INBOX_RETENTION_KEYS`' reason: a
 * third member added to `PwaColors` or `PwaSchemeColors` without a row here is a value an app can
 * leave blank, and `config.test.ts` asserts both lists against the types so the omission is a red
 * test rather than a manifest with an empty `theme_color`.
 */
export const PWA_SCHEMES = ['light', 'dark'] as const;
export const PWA_COLOR_KEYS = ['themeColor', 'backgroundColor'] as const;

/**
 * Appended only when the `pwa` block is what failed, and it carries the whole block rather than
 * the missing key: `pwa.enabled` is what turns four other requirements on, so a reader who set one
 * boolean needs to see the complete shape and the opt-out in the same line.
 */
export const PWA_FIX =
  "in app.config.ts, complete the pwa block: pwa: { enabled: true, offline: { fallback: '/offline' }, name: 'My App', colors: { light: { themeColor: '#1b1f3b', backgroundColor: '#ffffff' }, dark: { themeColor: '#1b1f3b', backgroundColor: '#0b0d1a' } } } — a browser paints the install splash and the address bar from those four values before any stylesheet loads, so there is nothing for the framework to derive them from, and offline.fallback is the document the emitted sw.js serves when the network is gone, so add a route at that path too; or set pwa.enabled: false";

/**
 * Every rule `validate` applies to the block, appended to the caller's own issue list. Answers
 * whether IT found anything, so the pwa remedy rides only on a pwa finding: `issues` may already
 * hold a bad locale, and a fix line naming the install block for that is axiom 4 broken.
 *
 * `describeValue` for the reason the retention windows use it — this is where an untyped config
 * object crosses into the framework, so every value here is `unknown` however the interface types it.
 */
export function pwaIssues(pwa: PwaConfig, issues: string[]): boolean {
  // `typeof`, never truthiness: `enabled: 'false'` turned the PWA ON. A switch's own message is its
  // remedy, so these are pushed before `before` and never earn the install-block fix line.
  for (const key of PWA_SWITCHES) {
    const issue = booleanIssue(`pwa.${key}`, pwa[key]);
    if (issue !== undefined) issues.push(issue);
  }
  if (pwa.enabled !== true) return false;
  const before = issues.length;
  const { name, colors } = pwa;
  if (typeof name !== 'string' || name.trim() === '') {
    issues.push(`pwa.name is required when pwa.enabled is true, and is ${describeValue(name)}`);
  }
  // An ABSOLUTE path, screened here rather than at emit for this file's own stated reason: a
  // relative one resolves against whatever document registered the worker, so `offline` served
  // under `/posts/1` is `/posts/offline` — a 404 cached as the answer to every offline navigation.
  // `pwa.enabled` means an installable app, and an installable app that shows the browser's error
  // page offline is the failure the whole block exists to prevent, so this is required rather
  // than optional: the alternative is two meanings for one switch (axiom 1).
  // Same origin, too: `//host/offline` and `/\host/offline` start with `/` and are still another
  // host, which the worker would precache and serve as this app's offline page.
  const fallback: unknown = pwa.offline?.fallback;
  if (!isSameOriginPath(fallback)) {
    issues.push(
      `pwa.offline.fallback is required when pwa.enabled is true and must be an absolute route path on this origin like "/offline", and is ${describeValue(fallback)}`,
    );
  }
  for (const key of ['image', 'font'] as const) {
    const placeholder: unknown = pwa.offline?.[key];
    if (placeholder === undefined || placeholder === null || isSameOriginPath(placeholder))
      continue;
    issues.push(
      `pwa.offline.${key} must be a path on this origin like "/offline.svg", and is ${describeValue(placeholder)}`,
    );
  }
  const personal: unknown = pwa.offline?.personalPages;
  if (personal !== undefined && personal !== 'never' && personal !== 'last-member') {
    issues.push(
      `pwa.offline.personalPages must be 'never' or 'last-member', and is ${describeValue(personal)}`,
    );
  }
  // `typeof !== 'object' || null`, never `=== undefined`: an untyped `app.config.ts` writing
  // `pwa.colors: null` reached `null[scheme]` one line down and took the boot out with a native
  // `TypeError`, from the validator whose whole job is producing an instruction instead of one.
  if (colors === null || typeof colors !== 'object') {
    issues.push(
      `pwa.colors is required when pwa.enabled is true, for both light and dark, and is ${describeValue(colors)}`,
    );
  } else {
    for (const scheme of PWA_SCHEMES) {
      for (const key of PWA_COLOR_KEYS) {
        const value: unknown = colors[scheme]?.[key];
        if (typeof value === 'string' && value.trim() !== '') continue;
        issues.push(
          `pwa.colors.${scheme}.${key} must be a CSS colour, not ${describeValue(value)}`,
        );
      }
    }
  }
  manifestIssues(pwa, issues);
  return issues.length > before;
}

/** Appended only when the push half of the block is what failed. */
export const PWA_PUSH_FIX =
  "set pwa.vapid: { subject: 'mailto:ops@example.com' } beside pwa.push: true in app.config.ts — push services write to that address about this server — then x vapid create for the key pair; or set pwa.push: false and delete pwa.vapid";

/**
 * One `pwa.vapid.pushHosts` entry: a bare DNS name with a dot — no scheme, port, path or wildcard
 * (a listed name admits its subdomains), never `localhost` or an IP literal, which would hand the
 * push sender back the hole the list closes. Checked at boot, so `@ultimat3/pwa`'s list holds only
 * names that passed it.
 */
export function pushHostShape(entry: unknown): string | undefined {
  if (typeof entry !== 'string') return 'is not a string';
  if (
    !/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/i.test(
      entry,
    )
  ) {
    return 'is not a host name like push.example.com (no scheme, port, path or wildcard)';
  }
  if (/\.localhost$/i.test(entry)) return 'names this machine';
  return undefined;
}

/** `mailto:someone` or an absolute `https:` URL — RFC 8292's two forms, nothing else. */
const isVapidSubject = (value: unknown): boolean => {
  if (typeof value !== 'string') return false;
  if (/^mailto:[^\s@]+@[^\s@]+$/.test(value)) return true;
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
};

/**
 * The push rules, apart from `pwaIssues` because their remedy is another sentence. Push asks for
 * nothing unless the app is installable, exactly like the rest of the block — `enabled: false`
 * emits no worker for a push handler to live in.
 */
export function pwaPushIssues(pwa: PwaConfig, issues: string[]): boolean {
  if (pwa.enabled !== true) return false;
  const before = issues.length;
  const vapid: unknown = pwa.vapid;
  // A non-boolean `push` is `pwaIssues`' refusal already; here it is read as off.
  if (pwa.push !== true) {
    if (vapid !== undefined) {
      issues.push('pwa.vapid is set while pwa.push is false, so nothing reads it');
    }
    return issues.length > before;
  }
  // `push: true` with no `vapid` at all booted on 26.0.0, where the key wired nothing — so in 26.x
  // it still boots, with push left unwired (`pushWired`) and the boot saying so. A later major refuses it.
  if (vapid === undefined) return false;
  const subject: unknown =
    vapid !== null && typeof vapid === 'object' ? (vapid as { subject?: unknown }).subject : vapid;
  if (!isVapidSubject(subject)) {
    issues.push(
      `pwa.vapid.subject is required when pwa.push is true and must be a mailto: address or an https: URL, and is ${describeValue(subject)}`,
    );
  }
  const hosts: unknown =
    vapid !== null && typeof vapid === 'object'
      ? (vapid as { pushHosts?: unknown }).pushHosts
      : undefined;
  if (hosts !== undefined) {
    if (!Array.isArray(hosts)) {
      issues.push(`pwa.vapid.pushHosts must be a list of host names, not ${describeValue(hosts)}`);
    } else {
      for (const host of hosts as readonly unknown[]) {
        const problem = pushHostShape(host);
        if (problem !== undefined) {
          issues.push(`pwa.vapid.pushHosts contains ${describeValue(host)}, which ${problem}`);
        }
      }
    }
  }
  return issues.length > before;
}

/**
 * Whether this config wires Web Push: an installable app, `push: true`, and a `vapid` block. The
 * ONE answer the boot, the worker, `.env.example` and the drift gate read — `push: true` without
 * `vapid` is accepted in 26.x (it was on 26.0.0) and wires nothing.
 */
export const pushWired = (pwa: PwaConfig): boolean =>
  pwa.enabled && pwa.push && pwa.vapid !== undefined;

/** A path the manifest names must be absolute: a relative one resolves against the manifest's URL. */
const absolute = (value: unknown): boolean => typeof value === 'string' && value.startsWith('/');

const texts = (value: unknown): readonly unknown[] =>
  value !== null && typeof value === 'object' ? Object.values(value) : [value];

const isTextList = (value: unknown): boolean =>
  Array.isArray(value) && (value as readonly unknown[]).every((entry) => typeof entry === 'string');

const ICON_PURPOSES: readonly unknown[] = [undefined, 'any', 'maskable', 'monochrome'];

/** A browser drops an icon it cannot read, and says nothing: each entry is judged here. */
function iconIssues(icons: unknown, issues: string[]): void {
  if (icons === undefined) return;
  if (!Array.isArray(icons)) {
    issues.push(`pwa.icons must be a list, not ${describeValue(icons)}`);
    return;
  }
  for (const [i, icon] of (icons as readonly (Partial<PwaImage> | null | undefined)[]).entries()) {
    // Not `absolute`: `//host/icon.png` starts with a slash and is another site's.
    if (!isSameOriginPath(icon?.src)) {
      issues.push(
        `pwa.icons[${i}].src must be an absolute path like "/assets/icon-512.png", and is ${describeValue(icon?.src)}`,
      );
    }
    for (const key of ['sizes', 'type'] as const) {
      const value: unknown = icon?.[key];
      if (typeof value === 'string' && value.trim() !== '') continue;
      issues.push(
        `pwa.icons[${i}].${key} must be text like ${key === 'sizes' ? '"512x512"' : '"image/png"'}, and is ${describeValue(value)}`,
      );
    }
    if (!ICON_PURPOSES.includes(icon?.purpose)) {
      issues.push(
        `pwa.icons[${i}].purpose must be 'any', 'maskable' or 'monochrome', and is ${describeValue(icon?.purpose)}`,
      );
    }
  }
}

/** The optional manifest members, screened for the one mistake a browser drops them for silently. */
function manifestIssues(pwa: PwaConfig, issues: string[]): void {
  if (pwa.id !== undefined && !absolute(pwa.id)) {
    issues.push(`pwa.id must be an absolute path like "/", and is ${describeValue(pwa.id)}`);
  }
  for (const key of ['startUrl', 'scope'] as const) {
    const path: unknown = pwa[key];
    if (path === undefined || isSameOriginPath(path)) continue;
    issues.push(
      `pwa.${key} must be an absolute path on this origin like "/panel", and is ${describeValue(path)}`,
    );
  }
  const opens: unknown = pwa.startUrl ?? '/';
  // Only two paths can be compared: a value of any other kind was refused above, under its own key.
  if (
    isSameOriginPath(pwa.scope) &&
    isSameOriginPath(opens) &&
    !pathnameOf(opens).startsWith(pathnameOf(pwa.scope))
  ) {
    issues.push(
      `pwa.startUrl must be under pwa.scope, or an installed app opens outside its own window: ${pathnameOf(opens)} is not under ${pathnameOf(pwa.scope)}`,
    );
  }
  iconIssues(pwa.icons, issues);
  const categories: unknown = pwa.categories;
  if (categories !== undefined && !isTextList(categories)) {
    issues.push(`pwa.categories must be a list of strings, not ${describeValue(categories)}`);
  }
  // Not a list at all is the structure check's refusal already; here, an entry of the wrong kind.
  const neverCache: unknown = pwa.offline?.neverCache;
  if (Array.isArray(neverCache) && !isTextList(neverCache)) {
    issues.push(`pwa.offline.neverCache must list path strings, not ${describeValue(neverCache)}`);
  }
  const shortcuts: unknown = pwa.shortcuts ?? [];
  const screenshots: unknown = pwa.screenshots ?? [];
  // A list first: `shortcuts: 'x'` reached `.entries()` as a native TypeError.
  if (!Array.isArray(shortcuts)) {
    issues.push(`pwa.shortcuts must be a list, not ${describeValue(shortcuts)}`);
  } else {
    for (const [i, shortcut] of (shortcuts as readonly (PwaShortcut | undefined)[]).entries()) {
      if (!absolute(shortcut?.url)) {
        issues.push(
          `pwa.shortcuts[${i}].url must be an absolute path, and is ${describeValue(shortcut?.url)}`,
        );
      }
    }
  }
  if (!Array.isArray(screenshots)) {
    issues.push(`pwa.screenshots must be a list, not ${describeValue(screenshots)}`);
    return;
  }
  for (const [i, screenshot] of (screenshots as readonly (PwaScreenshot | undefined)[]).entries()) {
    if (!texts(screenshot?.src).every(absolute)) {
      issues.push(
        `pwa.screenshots[${i}].src must be an absolute path (or one per locale), and is ${describeValue(screenshot?.src)}`,
      );
    }
  }
}

/** An origin no relative path can reach: a value that resolves anywhere else left this origin. */
const PROBE_ORIGIN = 'http://x.invalid';

/** The pathname a browser compares with a scope: dot segments resolved, no query, no fragment. */
const pathnameOf = (path: string): string => new URL(path, PROBE_ORIGIN).pathname;

/**
 * A path on THIS origin, as a browser will resolve it — the one predicate for every URL the worker
 * precaches and serves as an offline answer (`@ultimat3/pwa`'s build asks the same question).
 * Judged by RESOLUTION, never by the raw prefix: the URL parser strips a tab, CR or LF anywhere and
 * reads `\` as `/`, so `/\t/evil.test/x` is `//evil.test/x` once parsed. Every C0 control and DEL
 * is refused before the parse, as `@ultimat3/http`'s sign-in redirect does, and so is a value that
 * names a host, whichever: by the origin it resolves to, the probe's own host passed for this one. A
 * dot segment that leaves a `//` pathname (`/.//evil.test`) is refused after it, since any reader
 * without the base takes that pathname as a host.
 */
export function isSameOriginPath(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\/(?![\\/])/.test(value)) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return false;
  }
  let resolved: URL;
  try {
    resolved = new URL(value, PROBE_ORIGIN);
  } catch {
    return false;
  }
  return resolved.origin === PROBE_ORIGIN && !resolved.pathname.startsWith('//');
}
