/**
 * The web app manifest, generated from `app.config.ts`. Colours come from the design
 * tokens for BOTH schemes: the manifest spec carries one `theme_color`, so the dark value
 * is emitted as a media-scoped `<meta name="theme-color">` — otherwise an installed dark
 * app gets a light status bar on every launch.
 */

// `PwaColors`/`PwaSchemeColors` are tier 0's, not this package's. They were declared here as
// `ThemeTokens`/`SchemeColors` — structurally identical to what `app.config.ts` already carried,
// with no map between them and nothing asserting they agreed, which is the same axiom-1 defect the
// two `PwaConfig`s were. An app writes them once, in the one config file.
import type { PwaColors } from '@ultimat3/core';
import { escapeHtml, isSameOriginPath } from '@ultimat3/core';
import type { CapabilityFlags, ResolvedCapabilities } from './capabilities';
import { hasCapability, resolveCapabilities } from './capabilities';
import { PwaManifestInvalidError } from './errors';

export type DisplayMode = 'standalone' | 'fullscreen' | 'minimal-ui' | 'browser';
export type Orientation = 'any' | 'natural' | 'portrait' | 'landscape';

export interface ManifestIcon {
  readonly src: string;
  readonly sizes: string;
  readonly type: string;
  readonly purpose?: 'any' | 'maskable' | 'monochrome';
}

export interface ManifestShortcut {
  readonly name: string;
  readonly short_name?: string;
  readonly description?: string;
  readonly url: string;
  readonly icons?: readonly ManifestIcon[];
}

export interface ManifestScreenshot {
  readonly src: string;
  readonly sizes: string;
  readonly type: string;
  readonly form_factor?: 'narrow' | 'wide';
  readonly label?: string;
}

export interface ShareTarget {
  readonly action: string;
  readonly method: 'GET' | 'POST';
  readonly enctype?: string;
  readonly params: {
    readonly title?: string;
    readonly text?: string;
    readonly url?: string;
    readonly files?: readonly { readonly name: string; readonly accept: readonly string[] }[];
  };
}

export interface FileHandler {
  readonly action: string;
  readonly accept: Readonly<Record<string, readonly string[]>>;
}

export interface ProtocolHandler {
  readonly protocol: string;
  readonly url: string;
}

export interface WebManifest {
  readonly name: string;
  readonly short_name: string;
  readonly description?: string;
  readonly start_url: string;
  readonly scope: string;
  readonly id?: string;
  readonly display: DisplayMode;
  readonly display_override?: readonly DisplayMode[];
  readonly orientation: Orientation;
  readonly lang: string;
  readonly dir: 'ltr' | 'rtl' | 'auto';
  readonly theme_color: string;
  readonly background_color: string;
  readonly categories?: readonly string[];
  readonly icons: readonly ManifestIcon[];
  readonly shortcuts?: readonly ManifestShortcut[];
  readonly screenshots?: readonly ManifestScreenshot[];
  readonly share_target?: ShareTarget;
  readonly file_handlers?: readonly FileHandler[];
  readonly protocol_handlers?: readonly ProtocolHandler[];
}

/**
 * Everything `generateWebManifest` needs, which is NOT the `pwa` block of `app.config.ts` — this
 * type was called `PwaConfig` and said it was, while `@ultimat3/core` exported a different type of
 * the same name that really is the block. Two exported `PwaConfig`s with no map between them is
 * axiom 1, and the one that lied is this one: an app declares `name` and `colors`, and every other
 * member here is a caller's — `icons` comes from `planIcons`, `capabilities` from the build.
 * `packages/cli/src/pwa-artifacts.ts` is what composes the two into this.
 */
export interface WebManifestInput {
  readonly name: string;
  readonly shortName?: string;
  readonly description?: string;
  readonly startUrl?: string;
  readonly scope?: string;
  readonly id?: string;
  readonly display?: DisplayMode;
  readonly orientation?: Orientation;
  readonly lang?: string;
  readonly dir?: 'ltr' | 'rtl' | 'auto';
  readonly tokens: PwaColors;
  readonly categories?: readonly string[];
  readonly icons?: readonly ManifestIcon[];
  readonly shortcuts?: readonly ManifestShortcut[];
  readonly screenshots?: readonly ManifestScreenshot[];
  readonly shareTarget?: ShareTarget;
  readonly fileHandlers?: readonly FileHandler[];
  readonly protocolHandlers?: readonly ProtocolHandler[];
  readonly capabilities?: CapabilityFlags;
}

export interface ThemeColorMeta {
  readonly content: string;
  readonly media: string;
}

export interface WebManifestResult {
  readonly manifest: WebManifest;
  /** Emit both into `<head>`; the manifest can only carry one. */
  readonly themeColorMeta: readonly ThemeColorMeta[];
  readonly capabilities: ResolvedCapabilities;
}

export function generateWebManifest(config: WebManifestInput): WebManifestResult {
  assertValid(config);
  const capabilities = resolveCapabilities(config.capabilities);
  const scope = config.scope ?? '/';
  const display = config.display ?? 'standalone';
  const override = displayOverrideFor(display);

  const optional: MutableManifest = {};
  if (config.description !== undefined) optional.description = config.description;
  if (config.id !== undefined) optional.id = config.id;
  if (config.categories !== undefined) optional.categories = config.categories;
  if (config.shortcuts !== undefined) optional.shortcuts = config.shortcuts;
  if (config.screenshots !== undefined) optional.screenshots = config.screenshots;

  // A disabled capability contributes no manifest member at all — not an empty one.
  if (hasCapability(capabilities, 'shareTarget') && config.shareTarget !== undefined) {
    optional.share_target = config.shareTarget;
  }
  if (hasCapability(capabilities, 'fileHandlers') && config.fileHandlers !== undefined) {
    optional.file_handlers = config.fileHandlers;
  }
  if (hasCapability(capabilities, 'protocolHandlers') && config.protocolHandlers !== undefined) {
    optional.protocol_handlers = config.protocolHandlers;
  }

  const manifest: WebManifest = {
    name: config.name,
    short_name: config.shortName ?? shortNameFrom(config.name),
    start_url: config.startUrl ?? scope,
    scope,
    display,
    // Right after `display`, where it always was: an unchanged config emits unchanged bytes.
    ...(override.length > 0 ? { display_override: override } : {}),
    orientation: config.orientation ?? 'any',
    lang: config.lang ?? 'en',
    dir: config.dir ?? 'ltr',
    theme_color: config.tokens.light.themeColor,
    background_color: config.tokens.light.backgroundColor,
    icons: config.icons ?? [],
    ...optional,
  };

  return {
    manifest,
    themeColorMeta: [
      { content: config.tokens.light.themeColor, media: '(prefers-color-scheme: light)' },
      { content: config.tokens.dark.themeColor, media: '(prefers-color-scheme: dark)' },
    ],
    capabilities,
  };
}

/** The spec's own fallback chain for `display`, app windows only — `browser` is no window. */
const DISPLAY_CHAIN: readonly DisplayMode[] = ['fullscreen', 'standalone', 'minimal-ui'];

/**
 * `display_override` is read BEFORE `display`, so it must start where `display` does: a fixed
 * `['standalone','minimal-ui']` opened a `browser` app in its own window and gave a `fullscreen`
 * one browser UI. `browser` gets none — any override would be a window it did not ask for.
 */
function displayOverrideFor(display: DisplayMode): readonly DisplayMode[] {
  const from = DISPLAY_CHAIN.indexOf(display);
  return from < 0 ? [] : DISPLAY_CHAIN.slice(from);
}

type MutableManifest = { -readonly [K in keyof WebManifest]?: WebManifest[K] };

/** Home-screen labels are truncated by the OS well before this; the cap only bounds the string. */
const SHORT_NAME_MAX_CODE_POINTS = 12;

/**
 * CODE POINTS, never `slice` — `String.prototype.slice` counts UTF-16 code units, so a name whose
 * 12th unit is the high half of a surrogate pair (any emoji, any astral script) is cut mid
 * character, and the lone surrogate that survives is what every UTF-8 encoder replaces with U+FFFD.
 * The install prompt then offers a label ending in `` on the one surface a `short_name` exists for.
 */
function shortNameFrom(name: string): string {
  return Array.from(name).slice(0, SHORT_NAME_MAX_CODE_POINTS).join('');
}

const PROBE_ORIGIN = 'http://x.invalid';

/** As a browser compares them: both resolved, and of the scope the pathname alone. Never a path with an address. */
function withinScope(startUrl: string, scope: string): boolean {
  if (isSameOriginPath(startUrl) !== isSameOriginPath(scope)) return false;
  const opens = URL.parse(startUrl, PROBE_ORIGIN);
  const within = URL.parse(scope, PROBE_ORIGIN);
  if (opens === null || within === null || opens.origin !== within.origin) return false;
  return opens.pathname.startsWith(within.pathname);
}

function assertValid(config: WebManifestInput): void {
  if (config.name.trim() === '') {
    throw new PwaManifestInvalidError(
      'pwa.name is empty, so the install prompt would have no title',
      "pwa: { name: 'My App' }   // in app.config.ts",
    );
  }
  const scope = config.scope ?? '/';
  const startUrl = config.startUrl ?? scope;
  if (!withinScope(startUrl, scope)) {
    throw new PwaManifestInvalidError(
      `pwa.startUrl ${JSON.stringify(startUrl)} is outside pwa.scope ${JSON.stringify(scope)}, ` +
        'so the installed app would open out of scope',
      `pwa: { startUrl: '${scope}' }   // in app.config.ts — a path under pwa.scope, or a wider pwa.scope`,
    );
  }
  for (const scheme of ['light', 'dark'] as const) {
    const colors = config.tokens[scheme];
    if (colors.themeColor.trim() === '' || colors.backgroundColor.trim() === '') {
      throw new PwaManifestInvalidError(
        `pwa.tokens.${scheme} is missing themeColor or backgroundColor`,
        `pwa: { colors: { ${scheme}: { themeColor: '<colour>', backgroundColor: '<colour>' } } }   // in app.config.ts, beside the other scheme — both are required`,
      );
    }
  }
}

/** Deterministic serialization for the emitted `manifest.webmanifest`. */
export function serializeWebManifest(manifest: WebManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

export function renderThemeColorMeta(metas: readonly ThemeColorMeta[]): string {
  return metas
    .map(
      // Both values are attribute sinks. `assertValid` only asks that a token is non-empty, so a
      // quote in one emitted a second, live attribute — same class as `appleTouchLinks`, same
      // escaper, one per package rather than one per call site.
      (meta) =>
        `<meta name="theme-color" content="${escapeHtml(meta.content)}" media="${escapeHtml(meta.media)}">`,
    )
    .join('');
}
