import { describe, expect, test } from 'bun:test';
// why: Bun ships no path joiner, and `Bun.file` reads the wiki page at a joined path.
import { join } from 'node:path';
import { type AppConfigInput, defineConfig } from './config';
import { REMOVED_CONFIG_KEYS, removedKeyUpgradePage } from './config-removed';
import { isUltimateError, type UltimateError } from './errors';
import { upgradeSectionFor } from './index';

test.each([
  [3, '2.0.0', '200--300'],
  [4, '3.0.0', '300--400'],
  [5, '4.1.0', '410--500'],
  [25, '24.x', '24x--2500'],
  [99, '98.x', '98x--9900'],
] as const)('core publishes the upgrade section for major %s', (major, from, slug) => {
  expect(upgradeSectionFor(major)).toEqual({
    title: `${from} → ${major}.0.0, entry by entry`,
    url: `https://github.com/developerz-ai/ultimate/wiki/Upgrading#${slug}-entry-by-entry`,
    local: `wiki.Upgrading#${slug}-entry-by-entry`,
  });
  expect(removedKeyUpgradePage(`${major}.0.0`)).toBe(upgradeSectionFor(major).url);
});

/**
 * 25.0.0 deleted six `app.config.ts` keys. An app upgrading carries them in a file the compiler
 * may not see (a JS config, an overlay cast through `never`), and a key that is silently ignored
 * is the defect the deletion exists to end — so each one is REFUSED, by name, with its
 * replacement in the `fix:`, and the upgrade page of the major that removed it.
 */
const refusalOf = (...layers: readonly unknown[]): UltimateError => {
  const [base, ...overlays] = layers;
  try {
    defineConfig(base as AppConfigInput, ...(overlays as never[]));
  } catch (thrown) {
    if (isUltimateError(thrown)) return thrown;
  }
  return expect.unreachable(`defineConfig accepted ${JSON.stringify(layers)}`);
};

// Bun identifies headings rather than code examples; the fragment follows GitHub's wiki spelling.
function wikiHeadingTargets(page: string): ReadonlyMap<string, { title: string; level: number }> {
  const targets = new Map<string, { title: string; level: number }>();
  Bun.markdown.render(page, {
    heading: (title, { level }) => {
      const slug = title
        .toLowerCase()
        .replace(/[^a-z0-9 _-]/g, '')
        .replaceAll(' ', '-');
      const fragment = `#${slug}`;
      if (!targets.has(fragment)) targets.set(fragment, { title, level });
      return '';
    },
  });
  return targets;
}

const CASES: readonly (readonly [string, Record<string, unknown>, string])[] = [
  ['locales', { locales: ['en', 'es'] }, 'defineCatalogs'],
  ['defaultLocale', { defaultLocale: 'en' }, 'defineCatalogs'],
  ['defaultTimeZone', { defaultTimeZone: 'UTC' }, 'zone'],
  ['defaultCurrency', { defaultCurrency: 'USD' }, 'currency'],
  ['theme.tokens', { theme: { defaultMode: 'dark', tokens: { brand: 'primary' } } }, 'defineTheme'],
  // Two sources for one URL: endpoint #0 mounted here while its RFC 9728 metadata named its own.
  ['ai.mcp.path', { ai: { mcp: { expose: true, path: '/mcp' } } }, 'defineAppMcp({ path'],
];

/**
 * Keys earlier majors deleted, which `section()` carried through in silence until 25.0.0. Table
 * order, so the one-refusal test below can read `meta.removed` against it.
 */
const OLDER: readonly (readonly [string, string, Record<string, unknown>, string])[] = [
  ['realtime.heartbeatMs', '4.0.0', { realtime: { heartbeatMs: 15_000 } }, 'hello reply'],
  ['database.urlEnv', '4.0.0', { database: { urlEnv: 'DB' } }, 'DATABASE_URL'],
  ['database.poolSize', '4.0.0', { database: { poolSize: 3 } }, 'DATABASE_POOL_MAX'],
  ['database.schema', '4.0.0', { database: { schema: 'app' } }, 'search_path'],
  ['pwa.installPrompt', '8.0.0', { pwa: { installPrompt: true } }, 'installController'],
  ['auth.afterSignInPath', '8.0.0', { auth: { afterSignInPath: '/home' } }, 'sign-in route'],
  ['ai.modelEnv', '8.0.0', { ai: { modelEnv: 'MODEL' } }, 'llm({ model })'],
  ['cache.driver', '9.0.0', { cache: { driver: 'redis' } }, 'cache.tiers'],
  ['cache.urlEnv', '9.0.0', { cache: { urlEnv: 'R' } }, 'REDIS_URL'],
  ['realtime.tier', '10.0.0', { realtime: { tier: 'local-first' } }, 'channel()'],
  // 31.0.0: the bus is an adapter port — env default, or `transport` in runtime.ts.
  ['realtime.transport', '31.0.0', { realtime: { transport: 'nats' } }, 'apps/<app>/runtime.ts'],
  ['realtime.urlEnv', '31.0.0', { realtime: { urlEnv: 'BUS_URL' } }, 'to NATS_URL'],
];

describe('a key an earlier major removed', () => {
  test.each(OLDER)('%s is refused naming %s and its replacement', (key, major, said, by) => {
    const error = refusalOf({ name: 'myapp', ...said });
    expect(error.code).toBe('X_CONFIG_INVALID');
    expect(error.cause).toContain(`${key} was removed in ${major}`);
    expect(error.fix).toContain(`delete ${key} from app.config.ts`);
    expect(error.fix).toContain(by);
    expect(error.fix).toContain(removedKeyUpgradePage(major));
  });
});

describe('a key 25.0.0 removed', () => {
  test.each(CASES)(
    '%s is refused with X_CONFIG_INVALID naming its replacement',
    (key, said, by) => {
      const error = refusalOf({ name: 'myapp', ...said });
      expect(error.code).toBe('X_CONFIG_INVALID');
      expect(error.cause).toContain(`${key} was removed in 25.0.0`);
      expect(error.fix).toContain(by);
      expect(error.fix).toContain(`delete ${key} from app.config.ts`);
      expect(error.fix).toContain(removedKeyUpgradePage('25.0.0'));
      expect(error.meta).toEqual({ issues: [expect.stringContaining(key)], removed: [key] });
    },
  );

  test.each(CASES)('%s is refused from an overlay too', (key, said) => {
    expect(refusalOf({ name: 'myapp' }, said).cause).toContain(`${key} was removed in 25.0.0`);
  });

  test('every removed key in one config is named in one refusal', () => {
    const all = Object.assign({ name: 'myapp' }, ...CASES.map(([, said]) => said));
    const error = refusalOf(all);
    for (const [key] of CASES) expect(error.cause).toContain(`${key} was removed`);
    expect(error.meta?.['removed']).toEqual(CASES.map(([key]) => key));
  });

  // `undefined` is a layer not saying — the rule every other key follows — so an overlay that
  // spreads a section with the key unset is not an app still writing it.
  test('a key written as undefined is not a key written', () => {
    const config = defineConfig({ name: 'myapp' }, {
      locales: undefined,
      theme: { tokens: undefined },
    } as never);
    expect(config.theme.defaultMode).toBe('system');
  });

  test('the table is these keys and every row carries a replacement', () => {
    expect(Object.keys(REMOVED_CONFIG_KEYS).sort()).toEqual(
      [
        ...['ai.mcp.path', 'defaultCurrency', 'defaultLocale', 'defaultTimeZone', 'jobs.driver'],
        ...['locales', 'theme.tokens', ...OLDER.map(([key]) => key)],
      ].sort(),
    );
    for (const row of Object.values(REMOVED_CONFIG_KEYS)) {
      expect(row.removedIn).toMatch(/^\d+\.0\.0$/);
      expect(row.instead.length).toBeGreaterThan(20);
    }
  });
});

describe('the config an app gets carries none of them', () => {
  test('no top-level removed key, and theme is defaultMode alone', () => {
    const config = defineConfig({ name: 'myapp' });
    for (const key of ['locales', 'defaultLocale', 'defaultTimeZone', 'defaultCurrency']) {
      expect(Object.hasOwn(config, key)).toBe(false);
    }
    expect(Object.keys(config.theme)).toEqual(['defaultMode']);
    expect(Object.keys(config.ai.mcp)).toEqual(['expose']);
    expect(Object.keys(config.realtime)).not.toContain('transport');
    expect(Object.keys(config.realtime)).not.toContain('urlEnv');
  });

  test.each(['```', '~~~'])('a walkthrough inside a %s code fence has no target', (fence) => {
    const title = '4.1.0 → 5.0.0, entry by entry';
    const fragment = '#410--500-entry-by-entry';
    expect(wikiHeadingTargets(`## ${title}\n`).get(fragment)).toEqual({ title, level: 2 });
    expect(wikiHeadingTargets(`${fence}md\n## ${title}\n${fence}\n`).has(fragment)).toBe(false);
  });

  test('every removedIn names a walkthrough wiki/Upgrading.md carries', async () => {
    const page = await Bun.file(join(import.meta.dir, '../../../wiki/Upgrading.md')).text();
    const targets = wikiHeadingTargets(page);
    for (const [key, { removedIn }] of Object.entries(REMOVED_CONFIG_KEYS)) {
      const layer = key
        .split('.')
        .reduceRight<object | boolean>((value, name) => ({ [name]: value }), true);
      const error = refusalOf({ name: 'myapp' }, layer);
      const fragment =
        /https:\/\/github\.com\/developerz-ai\/ultimate\/wiki\/Upgrading(#\S+?)(?=\. |\s|$)/.exec(
          error.fix,
        )?.[1];
      const target = fragment === undefined ? undefined : targets.get(fragment);
      expect([key, target?.level, target?.title.split(' → ')[1]]).toEqual([
        key,
        2,
        `${removedIn}, entry by entry`,
      ]);
    }
  });

  // The fix of a deleted setter names the line that replaces it, never the setter.
  test('no row tells an app to call a setter the boot no longer honours', () => {
    for (const [key, row] of Object.entries(REMOVED_CONFIG_KEYS)) {
      expect([key, /\bset[A-Z]\w*\(/.test(row.instead)]).toEqual([key, false]);
    }
  });
});
