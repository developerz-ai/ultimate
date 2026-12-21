// Guards the one-source-of-truth rule: the SCSS partials are canonical, so if
// tokens.ts drifts from them this fails — which is what `x verify` reports.

import { describe, expect, test } from 'bun:test';
import { UI_ERROR_CODES } from '../errors';
import {
  ALIAS_ROLES,
  assertColorRole,
  breakpointTokens,
  CHART_ROLES,
  COLOR_ALIASES,
  COLOR_ROLES,
  color,
  colorRgb,
  colorTokens,
  colorVar,
  durationTokens,
  fontWeightTokens,
  lineHeightTokens,
  radiusTokens,
  SHADOW_NAMES,
  shadowTokens,
  spaceTokens,
  strokeTokens,
  touchTokens,
  withAliases,
  zTokens,
} from './tokens';

const here = Bun.fileURLToPath(new URL('.', import.meta.url));

async function scss(file: string): Promise<string> {
  return await Bun.file(`${here}${file}`).text();
}

/** Extract a flat `$name: ( key: value, ... );` map from SCSS source text. */
function parseScssMap(source: string, name: string): Record<string, string> {
  const block = new RegExp(`\\$${name}:\\s*\\(([\\s\\S]*?)\\n\\);`).exec(source);
  if (!block?.[1]) return expect.unreachable(`map $${name} not found in SCSS source`);
  const out: Record<string, string> = {};
  for (const raw of block[1].split('\n')) {
    const line = raw
      .replace(/\/\/.*$/, '')
      .trim()
      .replace(/,$/, '');
    if (!line) continue;
    const at = line.indexOf(':');
    if (at === -1) continue;
    out[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return out;
}

function mirror(record: Readonly<Record<string, string>>): Record<string, string> {
  return { ...record };
}

describe('SCSS <-> TS token parity', () => {
  test('role() hands rgb() its alpha as a number, never an interpolated string', async () => {
    // Sass 2 checks rgb()'s channels and refuses `/ #{$alpha}` (a string): every app compiling
    // the tokens with Sass 2 failed. The pinned Sass 1 prints both alike, so the source holds it.
    const source = await scss('_colors.scss');
    const role = source.slice(source.indexOf('@function role('));
    const body = role.slice(0, role.indexOf('\n}\n'));
    // Both returns — the alias branch and the plain one — carry the caller's alpha.
    expect(body.match(/@return rgb\(.*\/ \$alpha\);/g)).toHaveLength(2);
    expect(body).not.toContain('#{$alpha}');
  });

  test('colour roles and channels match _colors.scss exactly', async () => {
    const source = await scss('_colors.scss');
    expect(parseScssMap(source, 'light')).toEqual(mirror(colorTokens.light));
    expect(parseScssMap(source, 'dark')).toEqual(mirror(colorTokens.dark));
    expect(parseScssMap(source, 'aliases')).toEqual(mirror(COLOR_ALIASES));
  });

  test('an alias role renders as its source until something sets it', () => {
    for (const role of ALIAS_ROLES) {
      const source = COLOR_ALIASES[role];
      expect(withAliases(colorTokens.light)[role]).toBe(colorTokens.light[source]);
      expect(colorRgb('dark', role)).toBe(colorRgb('dark', source));
    }
    expect(withAliases({ ...colorTokens.light, link: '1 2 3' }).link).toBe('1 2 3');
    expect(Object.keys(colorTokens.light)).not.toContain('link');
    expect(colorVar('link')).toBe('var(--color-link, var(--color-accent))');
    expect(colorVar('focus')).toBe('var(--color-focus, var(--color-accent))');
    expect(colorVar('accent')).toBe('var(--color-accent)');
  });

  test('every declared role appears in both themes', () => {
    for (const role of COLOR_ROLES) {
      expect(colorTokens.light[role]).toMatch(/^\d+ \d+ \d+$/);
      expect(colorTokens.dark[role]).toMatch(/^\d+ \d+ \d+$/);
    }
    expect(Object.keys(colorTokens.light)).toEqual([...COLOR_ROLES]);
  });

  test('scale maps match their SCSS partials', async () => {
    expect(parseScssMap(await scss('_space.scss'), 'space')).toEqual(mirror(spaceTokens));
    expect(parseScssMap(await scss('_radius.scss'), 'radius')).toEqual(mirror(radiusTokens));
    expect(parseScssMap(await scss('_stroke.scss'), 'stroke')).toEqual(mirror(strokeTokens));
    expect(parseScssMap(await scss('_z.scss'), 'z')).toEqual(mirror(zTokens));
    expect(parseScssMap(await scss('_motion.scss'), 'duration')).toEqual(mirror(durationTokens));
    expect(parseScssMap(await scss('_breakpoints.scss'), 'breakpoints')).toEqual(
      mirror(breakpointTokens),
    );
    const type = await scss('_typography.scss');
    expect(parseScssMap(type, 'font-weight')).toEqual(mirror(fontWeightTokens));
    expect(parseScssMap(type, 'line-height')).toEqual(mirror(lineHeightTokens));
    expect(parseScssMap(await scss('_touch.scss'), 'touch')).toEqual(mirror(touchTokens));
  });

  test('shadows differ per theme so dark elevation stays visible', async () => {
    const source = await scss('_shadow.scss');
    expect(parseScssMap(source, 'shadow-light')).toEqual(mirror(shadowTokens.light));
    expect(parseScssMap(source, 'shadow-dark')).toEqual(mirror(shadowTokens.dark));
    expect(Object.keys(shadowTokens.light)).toEqual([...SHADOW_NAMES]);
    expect(Object.keys(shadowTokens.dark)).toEqual([...SHADOW_NAMES]);
    for (const rung of SHADOW_NAMES) {
      expect(shadowTokens.dark[rung]).not.toBe(shadowTokens.light[rung]);
    }
  });

  /**
   * A glow and a tinted lift are drawn from the ACCENT role, never a channel literal: the one
   * shadow that has to follow a brand's accent is the one that names it. A literal here would keep
   * the shipped blue under a `defineTheme()` cyan.
   */
  test('the glow and tinted rungs read the accent role in both themes', () => {
    for (const theme of ['light', 'dark'] as const) {
      for (const rung of SHADOW_NAMES.filter((name) => /^(glow|tinted)-/.test(name))) {
        expect(`${theme}.${rung}: ${shadowTokens[theme][rung]}`).toMatch(
          /: 0 \d+(px)? \d+px rgb\(var\(--color-accent\) \/ 0\.\d+\)$/,
        );
      }
    }
    // A glow has no offset — it is a halo, not a drop. A tinted lift has one, or it is a glow.
    expect(shadowTokens.light['glow-md']).toStartWith('0 0 ');
    expect(shadowTokens.light['tinted-md']).not.toStartWith('0 0 ');
  });

  test('the touch target is the 44px WCAG 2.5.5 floor, as rem so it scales with text', () => {
    expect(Number.parseFloat(touchTokens.target) * 16).toBe(44);
    expect(touchTokens.target).toEndWith('rem');
  });

  test('the chart series are eight roles, numbered, and part of the colour role list', () => {
    expect([...CHART_ROLES] as string[]).toEqual(
      Array.from({ length: 8 }, (_, i) => `chart-${i + 1}`),
    );
    for (const role of CHART_ROLES) expect(COLOR_ROLES as readonly string[]).toContain(role);
  });

  /**
   * EVERY stylesheet this package ships, not a hand-listed three. Biome ignores `.scss` entirely
   * (`bunx biome check packages/ui/src/global.scss` answers "these paths were provided but
   * ignored"), so this test is the only enforcement of the no-raw-colours rule in the repo — and
   * it used to name `_mixins.scss`, `reset.scss` and `theme.scss` and nothing else, which is none
   * of the 51 component stylesheets a raw hex would actually break theming in.
   *
   * The two exemptions are the canonical sources a literal is *supposed* to live in: the channel
   * triples every role resolves through, and the elevation ramp, which is per-theme by
   * construction and has no role to point at.
   */
  const CANONICAL_COLOUR_FILES = new Set(['tokens/_colors.scss', 'tokens/_shadow.scss']);

  /** A hex literal, or a colour function called with numbers instead of `var(--color-…)`. */
  const RAW_COLOUR = /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\(\s*[\d.]/;

  const stylesheets = async (): Promise<readonly string[]> => {
    const root = `${here}..`;
    const found: string[] = [];
    for await (const path of new Bun.Glob('**/*.scss').scan({ cwd: root, absolute: false })) {
      found.push(path.split('\\').join('/'));
    }
    return found.sort();
  };

  test('every colour role is used through a custom property, never inlined', async () => {
    const files = await stylesheets();
    // A glob that found nothing would pass forever — the failure mode this test exists to prevent.
    expect(files.length).toBeGreaterThan(50);
    expect(files).toContain('components/Button.module.scss');
    const offenders: string[] = [];
    for (const path of files) {
      if (CANONICAL_COLOUR_FILES.has(path)) continue;
      if (RAW_COLOUR.test(await Bun.file(`${here}../${path}`).text())) offenders.push(path);
    }
    expect(offenders).toEqual([]);
  });
});

/**
 * The other half of "one source of truth": a scale that is EMITTED but has no function to read it
 * back is a custom property every author has to spell by hand, which is the one thing
 * `@use '../tokens' as t` exists to stop.
 *
 * `--tracking-*` was emitted with no `tracking()` from the first commit through 19.1.3, so
 * `t.tracking(wide)` in an app stylesheet failed the build with `Undefined function` — and this
 * package's own `reset.scss` wrote `letter-spacing: var(--tracking-tight)` directly beneath three
 * `t.*()` calls, breaking its own convention because there was nothing else to write. The parity
 * block above cannot see this: it asks whether a TS mirror agrees with a map, which is a different
 * question, and `$letter-spacing` is not in it either.
 *
 * The prefixes are read out of each `emit` mixin, never hand-listed — a hand-written table would
 * have skipped `$letter-spacing` exactly as the parity test did — and then PINNED, so a new scale
 * arriving without its accessor fails here rather than in an app's build.
 */
describe('every emitted scale has an accessor', () => {
  /** The custom-property prefixes a partial's `emit` mixin writes, in source order. */
  function emittedPrefixes(source: string): readonly string[] {
    const emit = /@mixin emit \{([\s\S]*?)\n\}/.exec(source)?.[1];
    if (emit === undefined) return expect.unreachable('the partial has no @mixin emit');
    return [...emit.matchAll(/--([a-z-]+)-#\{\$[a-z]+\}/g)].map((match) => match[1] as string);
  }

  /**
   * `@function <name>($x) { @return var(--<name>-#{$x}); }`. The backreference is the point: a
   * function that interpolates some OTHER parameter is not an accessor for this scale, and the
   * parameter is `$step` in `_space.scss` and `$name` everywhere else.
   */
  const declaresAccessor = (source: string, name: string): boolean =>
    new RegExp(
      `@function ${name}\\((\\$[a-z]+)\\) \\{\\s*@return var\\(--${name}-#\\{\\1\\}\\);`,
    ).test(source);

  /**
   * `_colors.scss` and `_shadow.scss` are absent because neither emits in this shape — colours go
   * through four themed blocks and a `channels` mixin, shadows through `levels($map)` — and both
   * already have their accessor (`role()`, `shadow()`).
   *
   * `--font-sans` / `--font-mono` / `--font-data` are the one exemption: the slots `defineTheme()`
   * REPLACES, not rungs on a scale, so a stack is picked whole and there is nothing for a
   * `font('sans')` to compose.
   */
  const EMITTED: readonly (readonly [string, readonly string[]])[] = [
    ['_typography.scss', ['font', 'text', 'weight', 'leading', 'tracking']],
    ['_touch.scss', ['touch']],
    ['_space.scss', ['space']],
    ['_radius.scss', ['radius']],
    ['_stroke.scss', ['stroke']],
    ['_motion.scss', ['duration', 'easing']],
    ['_z.scss', ['z']],
  ];
  const NO_ACCESSOR = new Set(['font']);

  test('each partial emits exactly the scales it is pinned at', async () => {
    for (const [file, prefixes] of EMITTED) {
      expect(emittedPrefixes(await scss(file))).toEqual([...prefixes]);
    }
  });

  test('and every one of them is reachable through a function', async () => {
    const missing: string[] = [];
    for (const [file, prefixes] of EMITTED) {
      const source = await scss(file);
      for (const prefix of prefixes) {
        if (!NO_ACCESSOR.has(prefix) && !declaresAccessor(source, prefix)) {
          missing.push(`${file}: ${prefix}()`);
        }
      }
    }
    expect(missing).toEqual([]);
  });
});

describe('token helpers', () => {
  test('color() composites alpha off the same channel token', () => {
    expect(color('bg')).toBe('rgb(var(--color-bg) / 1)');
    expect(color('accent', 0.25)).toBe('rgb(var(--color-accent) / 0.25)');
  });

  test('colorRgb() resolves per theme for canvas and email consumers', () => {
    expect(colorRgb('light', 'bg')).toBe('rgb(253 246 240)');
    expect(colorRgb('dark', 'bg')).toBe('rgb(18 18 20)');
    expect(colorRgb('dark', 'accent', 0.4)).toBe('rgb(96 170 240 / 0.4)');
  });

  test('an unknown role throws X_TOKEN_UNKNOWN with a fix', () => {
    try {
      assertColorRole('brand-blue-500');
      expect.unreachable('expected a throw');
    } catch (error) {
      const err = error as { code?: string; fix?: string };
      expect(err.code).toBe(UI_ERROR_CODES.tokenUnknown);
      expect(err.fix).toContain('_colors.scss');
    }
  });
});
