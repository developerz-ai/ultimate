// What a container loads, as a build error. `@ultimat3/cli/serve` is the one import an app's
// `apps/web/server.ts` makes, and its module graph must carry nothing that exists for development
// or tests: `@ultimat3/testing` (38 modules rode in through the live replicator until it moved to
// `@ultimat3/realtime/server`), the CLI's scaffold templates, the e2e driver, the CDP browser.
// The barrel it replaced was 1,349 modules.
//
// Pinned PER ROLE, because a role imports what it runs: the static graph is what `ROLE=migrate`
// evaluates, `serve-boot.ts` is what every serving role adds behind `serveApp`'s one
// `await import()`, `serve-web.ts` is what `ROLE=web` adds behind one more, and
// everything else reachable is loaded on first use (Babel when an image has no prebuilt store,
// `nats` when the app's transport is NATS, the admin mount when the app declares one, the manifest
// projection when `BUILD_ID` is unstamped).

import { describe, expect, test } from 'bun:test';
import { MIGRATE_CEILING, SERVING_ROLE_CEILING } from './serve-graph-ceilings-fixture';
import { evaluatedWith, moduleGraphOf } from './serve-graph-fixture';
import { WEB_ROLE_CEILING } from './serve-graph-web-ceiling-fixture';

/** Never a production module: a harness, a generator's text, a browser driver. */
const FORBIDDEN = /packages\/testing\/|packages\/cli\/src\/templates\/|\/e2e-|\/cdp-/;

/**
 * What only a process that serves documents evaluates. In the static graph these were 107 modules
 * every worker, scheduler and migrate pod loaded to render nothing (966 static, 2026-10-01).
 */
// `admin/src/{audit,error-groups}-schema.ts`, `mcp/src/confirmation-schema.ts` and
// `pwa/src/push-schema.ts` are the admin, mcp and pwa modules every role may load: the leaves the
// boot's `FRAMEWORK_SCHEMA` applies `x_admin_audit`, `x_error_groups`, `x_mcp_confirmations` and
// `x_push_subscriptions` from, reached as
// `@ultimat3/admin/schema`, `@ultimat3/mcp/schema` and `@ultimat3/pwa/schema`.
const WEB_ONLY =
  /packages\/pwa\/src\/(?!push-schema\.ts$)|packages\/(?:manifest|ui)\/src\/|packages\/mcp\/src\/(?!confirmation-schema\.ts$)|packages\/admin\/src\/(?!(?:audit|error-groups)-schema\.ts$)|packages\/cli\/src\/(?:serve-web|runtime-render|island-|sw-|pwa-|seo-routes|page-)/;

/**
 * What no role evaluates at boot, whatever the app: reachable only behind an `await import()` at
 * its point of use, or not from this entry at all. Each line was once in every role's graph.
 */
const NEVER_AT_BOOT: readonly (readonly [string, RegExp])[] = [
  // 66 vendor modules, ~545 kB of source, loaded by every app with realtime on or off — until
  // `@ultimat3/realtime/server` put the adapter behind `nats-open.ts`. Opened when `NATS_URL` is
  // set.
  ['the nats client', /\/node_modules\/(?:nats|nkeys\.js|tweetnacl)\//],
  // Ten modules only `x db gen`, `x db migrate` and the gate's `drift` step call; they rode
  // `@ultimat3/db`'s barrel until they moved to `@ultimat3/db/schema-dump`.
  [
    'the schema-dump family',
    /packages\/db\/src\/(?:catalog(?:-fold|-objects|-relations)?|dump-drift|introspect-catalog|object-drift|schema-dump(?:-table|-entry)?|schema-load)\.ts$/,
  ],
  // The fork check `x db gen`, `x db migrate` and `drift` run over the migrations folder: three
  // modules that landed on the barrel and raised every role's count by three.
  ['the migration-fork family', /packages\/db\/src\/migration-fork(?:-fold|-sql)?\.ts$/],
  // Five modules only `x db diagnostics` calls, on `@ultimat3/db/diagnostics` from the day they
  // landed: on the barrel every role evaluated them to serve nothing.
  [
    'the diagnostics family',
    /packages\/db\/src\/(?:db-diagnostics(?:-deadline|-redact|-rows|-sql)?|diagnostics-entry)\.ts$/,
  ],
  ['PGlite test-clock cleanup', /packages\/db\/src\/pglite-boundary\.ts$/],
  // The island builder and its compiler: an image is prebuilt, and a boot that is not loads them
  // through `island-store.ts`'s own import — in the web role, never in a worker.
  ['Babel', /\/node_modules\/@babel\//],
];

describe('the @ultimat3/cli/serve module graph', () => {
  test('carries no test, template, e2e or cdp module, and each role stays under its pin', async () => {
    const inputs = await moduleGraphOf('serve-entry.ts');
    const all = Object.keys(inputs);
    const named = (suffix: string): string => all.find((path) => path.endsWith(suffix)) ?? '';
    const entry = named('packages/cli/src/serve-entry.ts');
    // What `serveApp` imports for every role but `migrate`, and what the web role adds to it.
    const serving = [entry, named('packages/cli/src/serve-boot.ts')];
    const webEntry = named('packages/cli/src/serve-web.ts');
    // Non-vacuity: a build that answered no metafile, or one that lost an entry, would pass every
    // assertion below.
    expect(all.length).toBeGreaterThan(100);
    expect([...serving, webEntry]).not.toContain('');
    // Everything reachable, lazily or not: a forbidden module behind `await import()` still ships.
    expect(all.filter((path) => FORBIDDEN.test(path))).toEqual([]);

    const migrate = evaluatedWith(inputs, [entry]);
    // `ROLE=migrate` applies SQL files and exits: it boots no service and no role.
    expect(
      migrate.filter((path) => /cli\/src\/(?:runtime-services|serve-boot|role-)/.test(path)),
    ).toEqual([]);
    expect(migrate.length).toBeLessThanOrEqual(MIGRATE_CEILING);

    const everyRole = evaluatedWith(inputs, serving);
    // The property per-role loading rests on: the web surface is a CHOICE of the boot. One static
    // import of `serve-web.ts`, or of anything only it needs, puts it back in every role.
    expect(everyRole.filter((path) => WEB_ONLY.test(path))).toEqual([]);
    expect(everyRole.length).toBeGreaterThan(migrate.length);
    expect(everyRole.length).toBeLessThanOrEqual(SERVING_ROLE_CEILING);

    const web = evaluatedWith(inputs, [...serving, webEntry]);
    expect(web.length).toBeGreaterThan(everyRole.length);
    expect(web.length).toBeLessThanOrEqual(WEB_ROLE_CEILING);

    // The web role's graph is the widest: clean there is clean in every role.
    for (const [name, pattern] of NEVER_AT_BOOT) {
      expect([name, web.filter((path) => pattern.test(path))]).toEqual([name, []]);
    }
    // And each one still SHIPS — reachable behind its `await import()` — except the schema-dump
    // family, which a container never calls at all.
    expect(all.some((path) => /\/node_modules\/nats\//.test(path))).toBe(true);
    expect(all.some((path) => /\/node_modules\/@babel\//.test(path))).toBe(true);
  }, 60_000);
});
