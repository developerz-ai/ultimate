// `x dev`'s boot: every role in one Bun process, embedded Postgres/events/storage started for real,
// the app's own modules loaded into the framework's registries, the route table they hold served
// over HTTP with `/_x` beside it, and the watcher that rebuilds on save (`dev-rebuild.ts`). The
// command that prints it and holds the process is `cmd-dev.ts`.

import { devShellStyle } from '@ultimat3/admin/dev';
import type { Role } from '@ultimat3/core';
import { subscribe, subscribeSemconvMetrics, systemClock } from '@ultimat3/core';
import { installBuildId } from '@ultimat3/core/adapter';
import { configureOutboundProxy } from '@ultimat3/core/outbound';
import type { OverlayNotice, RequestContext } from '@ultimat3/http';
import { asCtx, subscribeRequestTimings } from '@ultimat3/http';
import { loadSignInPath } from './app-auth';
import { loadAppConfig } from './app-config-load';
import type { StalePin } from './app-reload-graph';
import { enableReloadTracking, pinConfig } from './app-reload-graph';
import { loadAppRuntime } from './app-runtime';
import { pgliteOpens, startOverUnopenable } from './dev-boot-data-dir';
import type { DevDashboardInput, DevStatus } from './dev-dashboard';
import { devPanels } from './dev-dashboard';
import { createInvalidationLog } from './dev-dashboard-invalidations';
import { declareDevEnvironment, needsDevEnvironmentDeclaration } from './dev-environment';
import { dialableUrl } from './dev-host';
import { portTakenError } from './dev-lock';
import { createStatementLedger } from './dev-n-plus-one';
import type { DevState } from './dev-rebuild';
import { buildGeneration, devRebuilder } from './dev-rebuild';
import type { RefreshOutcome } from './dev-refresh';
import { devRefresh } from './dev-refresh';
import { devRouteTable } from './dev-route-table';
import { createTraceRecorder } from './dev-traces';
import { watchTree } from './dev-watch-tree';
import { armFailureCapture } from './failure-capture-boot';
import { FRAME_STYLE } from './island-harness';
import { isAddressInUse } from './metrics-endpoint';
import { appExtensions } from './migration-extensions';
import type { Finding } from './output';
import { plainRoutes } from './plain-routes';
import type { RunningRoles } from './role-start';
import { DEV_ROLES, startRoles } from './role-start';
import { armRowSecurity, rowSecurityDeclared } from './row-security-boot';
import type { DevServices } from './runtime-bindings';
import { resolveServices, withRealtimeEvents } from './runtime-bindings';
import { attachedIsr } from './runtime-isr';
import type { RuntimeOverrides } from './runtime-overrides';
import { replicaOverrides } from './runtime-replica';
import type { RunningServices } from './runtime-services';
import { releaseOrThrow, startServices } from './runtime-services';
import { metricsPortFor, releaseBoot } from './serve';
import type { ListenerTls } from './serve-env-tls';
import { loopFacts, loopFinding, loopNotice } from './statement-loop';
import { logDevProcesses } from './supervise-boot';
import { DEV_BINDING } from './web-binding';

export interface DevServer {
  readonly url: string;
  readonly services: DevServices;
  readonly roles: readonly Role[];
  /**
   * `BUILD_ID` when stamped — the id every response carries. Otherwise the manifest as it stands
   * now, so a reload that registers a new route moves it.
   */
  readonly buildId: string;
  /**
   * Modules that would not import, primitives that would not register, reloads that would not
   * build — and the statement loops this process has counted so far, which is what puts an N+1 in
   * `x dev`'s own output and in `--json` without a channel of its own.
   */
  readonly findings: readonly Finding[];
  readonly running: RunningRoles;
  readonly runtime: RunningServices;
  /** Panel keys `/_x` mounted, in tab order. Reported so `--json` names what is reachable. */
  readonly panels: readonly string[];
  /** `POST <path>` of the app's default MCP endpoint, or `null` when nothing was mounted. */
  readonly mcp: string | null;
  /** `POST <path>` of every mounted MCP endpoint, default first — `[]` when none was. */
  readonly mcpPaths: readonly string[];
  stop(): Promise<void>;
}

export interface StartDevOptions {
  readonly root: string;
  readonly port: number;
  /**
   * The interface every socket binds (`WebBinding` is one decision): `x dev --host`. Absent is
   * loopback. `/_x` answers a loopback peer and Host whatever this says (`hostRefusal`).
   */
  readonly hostname?: string;
  /** `x dev --tls`: the generated local pair (`dev-tls.ts`); the web listener serves https. */
  readonly tls?: ListenerTls;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly roles?: readonly Role[];
  /** `tabs` is what the open tabs were told; none is ever open without `refreshTabs`. */
  readonly onReload?: (file: string, durationMs: number, tabs: RefreshOutcome) => void;
  /**
   * An open tab refreshes itself once a save is served (`dev-refresh.ts`). `x dev` asks for it; a
   * scratch server (`x shot`, `x profile`) and a test boot the same way and leave the page alone.
   */
  readonly refreshTabs?: boolean;
  /**
   * A save this process cannot serve: it reached a module that defines a primitive
   * (`takeStalePins`), or changed what the boot mounted (`dev-rebuild-remount.ts`). Given, it is
   * called INSTEAD of `onReload` — `x dev`'s child prints `line`, the restart's own reason, then
   * drains and exits for its supervisor to boot a fresh one. Absent, the save is
   * `X_DEV_RESTART_REQUIRED` on `/_x`.
   */
  readonly onRestart?: (pins: readonly StalePin[], line: string) => void;
  /** A save that does not build (`DevRebuildOptions.onFailed`): on `/_x` and in the terminal. */
  readonly onFailed?: (finding: Finding) => void;
}

/**
 * The environment `devDashboard` refuses to mount in. Spread conditionally rather than passed as
 * `undefined`: `exactOptionalPropertyTypes` makes "absent" and "explicitly undefined" different
 * answers, and only the absent one lets the dashboard read the process environment itself.
 */
const envOf = (env: StartDevOptions['env']): { env?: string } => {
  const value = env['NODE_ENV'] ?? env['X_ENV'];
  return value === undefined ? {} : { env: value };
};

/**
 * Boot order is the production order: services first, then the app's modules (importing them IS
 * the registration), then the roles that serve what those modules registered. A module that
 * fails to import becomes a finding rather than a dead process — the point of the dev loop is to
 * still be reachable while something is broken.
 */
export async function startDev(options: StartDevOptions): Promise<DevServer> {
  // EVERY boot: a scratch server (`x shot`, `ui.shot`) boots here too, and without this a
  // fail-closed dev actor installs nothing — the picture is of a 401. Idempotent.
  declareDevEnvironment(options.env);
  // One process, always: a count the `.env` asks for production is said once and ignored here.
  logDevProcesses(options.env);
  // Before the first scan: the watcher's rescans evict a saved module AND everything importing it,
  // and that needs the import graph recorded as each module is first loaded (`app-reload-graph.ts`).
  enableReloadTracking(true);
  await pinConfig(options.root);
  // `serve.ts`'s `releaseBoot` shape: everything acquired from here on is released, newest first,
  // if the boot throws — a failed `x dev` left PGlite holding `.x/pgdata` for the retry to meet.
  const acquired: (() => void | Promise<void>)[] = [];
  try {
    // `serve-boot.ts`'s line, at its point: before any service or app module can send, so what the
    // proxy does to the app's own calls is seen here and not first in a container.
    acquired.push(configureOutboundProxy((await loadAppConfig(options.root))?.outbound));
    return await bootServices(options, acquired);
  } catch (error) {
    await releaseBoot(acquired);
    throw error;
  }
}

async function bootServices(
  options: StartDevOptions,
  acquired: (() => void | Promise<void>)[],
): Promise<DevServer> {
  // The declaration lands on `process.env`; the env this boot passes on must carry it too, or every
  // service resolved from `options.env` still reads no `ULTIMATE_ENV`.
  const env = needsDevEnvironmentDeclaration(options.env)
    ? { ...options.env, ULTIMATE_ENV: 'development' }
    : options.env;
  const resolved = resolveServices(options.root, env);
  // The app's `apps/<app>/runtime.ts`, read ONCE and handed to `startServices` exactly as
  // `serve.ts`'s `withAppRuntime` does — so the disks (`storage`), the queue, the mail driver and
  // every other override a deployment declares are the ones development runs too. Until 22.4 this
  // boot passed nothing here and built its own embedded disk, so an app's `/_storage` routes and its
  // actions wrote to two different places in `x dev` and to one in production.
  const appRuntime = await loadAppRuntime(options.root);
  // The roles decide whether this boot waits for the bus, exactly as a container's one role does.
  // An embedded data directory that will not open is set aside and the boot runs again over an
  // empty one — the developer is told where it went (`dev-boot-data-dir.ts`).
  const started = await startOverUnopenable(resolved.db, {
    start: () =>
      startServices(
        resolved,
        env,
        appRuntime,
        'apply',
        options.roles ?? DEV_ROLES,
        // Every role in one process: a bus that is away must not take the pages down with it.
        true,
      ),
    opens: (dataDir) => pgliteOpens(dataDir, () => appExtensions(options.root)),
    now: () => (appRuntime?.clock ?? systemClock).now(),
  });
  const runtime: RunningServices = started.value;
  const notices = started.notice === undefined ? [] : [started.notice];
  // The events binding the boot line reports is the bus the runtime chose, read off it.
  const services = withRealtimeEvents(resolved, env, appRuntime?.transport !== undefined);
  acquired.push(() => runtime.stop());
  return bootDev(options, services, runtime, acquired, appRuntime, notices);
}

async function bootDev(
  options: StartDevOptions,
  services: ReturnType<typeof resolveServices>,
  runtime: RunningServices,
  acquired: (() => void | Promise<void>)[],
  appRuntime: RuntimeOverrides | undefined,
  /** What the boot did on the developer's behalf and must say: a set-aside data directory. */
  notices: readonly Finding[],
): Promise<DevServer> {
  // Installed before the app loads, so a span opened during registration is already recorded.
  // Tracing is always on in the framework and free until something subscribes to `span.end`;
  // `x dev`'s recorder is that subscriber, which is the whole reason `/_x/timeline` has anything.
  const traces = createTraceRecorder();
  const unsubscribeTraces = subscribe('span.end', (event) => traces.exporter.export(event.payload));
  acquired.push(() => {
    unsubscribeTraces();
    traces.reset();
  });
  // Subscribed at the same moment and for the same reason: the timeline's SQL rows and the repeat
  // counts arrive together. A subscriber, never a slot — the app's own `db.statement` listeners
  // hear the same events beside it. The production boot subscribes ONE: the semconv histograms
  // (`subscribeSemconvMetrics`), so every statement there pays a dispatch, an event object and a
  // histogram record — never this ledger, which keeps every statement's text.
  const statements = createStatementLedger();
  const unsubscribeStatements = subscribe('db.statement', (event) =>
    statements.observer.onStatement(event.payload),
  );
  // The semconv histograms (`db_client_operation_duration_seconds`, …) on `x dev`'s `/metrics` too,
  // so a dashboard built against dev reads the series production exports.
  const unsubscribeMetrics = subscribeSemconvMetrics();
  // What `Server-Timing`'s breakdown (dev only) and `http.request.slow` read per request — the same
  // subscriber `startOtlpExport` installs on a production boot.
  const unsubscribeTimings = subscribeRequestTimings();
  // The `/_x` cache panel's history: the cache keeps no log of its own, the panel subscribes one.
  const invalidations = createInvalidationLog();
  const unsubscribeInvalidations = subscribe('cache.invalidate', (event) =>
    invalidations.record(event.payload),
  );
  acquired.push(() => {
    unsubscribeInvalidations();
    invalidations.reset();
    unsubscribeTimings();
    unsubscribeMetrics();
    unsubscribeStatements();
    statements.reset();
  });
  // ONE load at boot, the same call the rebuild below makes: the manifest and the findings are
  // two projections of one scan. Until 2026-09-07 this was `loadApp` for the findings and then
  // `appManifest` — which loads again — for the manifest, so a save landing between the two put
  // `/_x`'s findings and its manifest on different registration states.
  // The islands are built beside that load, never after it: `buildGeneration`, as every save does.
  const app = await buildGeneration(options.root);
  const state: DevState = {
    manifest: app.manifest,
    reloads: 0,
    reloadFinding: undefined,
    appFindings: app.findings,
    islands: app.islands,
  };
  // `serve-boot.ts`'s guard, at its point: after the app's modules, before any role serves. On
  // PGlite the boot serves as `x_app`; on an external database a role that bypasses is refused.
  const appConfig = await loadAppConfig(options.root);
  acquired.push(
    await armRowSecurity(rowSecurityDeclared(appConfig), {
      embedded: services.db.mode === 'embedded',
    }),
  );
  // ON in `x dev` whatever `app.config.ts` says: a 5xx here is one `x repro <requestId>` away.
  acquired.push(armFailureCapture(appConfig, { force: true, store: runtime.failureStore }));
  // The manifest's build id is a content hash of every fact below it, so a dev document's
  // `x-ultimate-build` header names the exact shape the client was served against. Pinned at
  // boot on purpose: the header is handed to the HTTP config and the render modes once, and a
  // reload cannot re-pin it — `state.manifest.buildId` is what `/_x` and `--json` report, so a
  // divergence between the two is visible rather than silent, and a restart closes it.
  // `BUILD_ID` wins when set — `serve.ts`'s rule, so an e2e `deploy.newBuild()` can restart `x dev`
  // as a new build with the same sources.
  // Stamped, it is ALSO what `server.buildId` answers below: the process serves no other build.
  const rawStamp = options.env['BUILD_ID'];
  const stamped = rawStamp !== undefined && rawStamp !== '' ? rawStamp : undefined;
  const buildId = stamped ?? state.manifest.buildId;
  // The pinned id is core's too, so `ctx.buildId` and `/healthz` name what the header names.
  acquired.push(installBuildId(buildId));

  // Known from the moment the listener stands (`onListen`), which is before the last role started: a
  // tab left open over a restart asks `/_x` at once. Dialable, never Bun's `http://0.0.0.0:<port>`:
  // the lock, `x shot` and `/_x` read it.
  let url = `http://localhost:${options.port}`;
  /** Those asked for, until the boot answers which of them the app declares. */
  let roles: readonly Role[] = options.roles ?? DEV_ROLES;
  // The loops come last and carry their request id, so a boot report reads as a boot report and
  // a diagnostic that arrived a minute later reads as one too.
  const findings = (): readonly Finding[] => {
    const loops = statements.repeats().map(loopFacts).map(loopFinding);
    return state.reloadFinding === undefined
      ? [...notices, ...state.appFindings, ...loops]
      : [...notices, ...state.appFindings, state.reloadFinding, ...loops];
  };
  // Read at request time, never captured at boot: `/_x/services` must report the reload counter
  // and the findings as they are now, not as they were when the route table was built.
  const dashboard: DevDashboardInput = {
    root: options.root,
    runtime,
    status: (): DevStatus => ({
      url,
      services,
      roles,
      findings: findings(),
      reloads: state.reloads,
    }),
    traces,
    statements,
    invalidations,
    ...envOf(options.env),
  };
  const panels = devPanels(dashboard).map((panel) => panel.key);

  // `x dev`'s own, so a reload can empty it (a save otherwise kept a page's first render for its
  // ttl); attached, so a tag bust reaches it too. Released with the roles.
  const { isr, release: releaseIsr } = attachedIsr({ buildId });
  acquired.push(releaseIsr);
  /** What keeps the build red now: a tab is never refreshed into one of these. */
  const waitsFor = (): readonly string[] =>
    [...state.appFindings, ...(state.reloadFinding === undefined ? [] : [state.reloadFinding])].map(
      (finding) => finding.code,
    );
  const refresh =
    options.refreshTabs === true
      ? devRefresh({ devUrl: () => url, waitsFor: waitsFor() })
      : undefined;
  if (refresh !== undefined) acquired.push(() => refresh.close());
  const { routes, theme, speculation, zone, inlineStyles, mcpPath, mcpPaths } = await devRouteTable(
    {
      isr,
      root: options.root,
      env: options.env,
      buildId,
      storage: runtime.storage,
      dashboard,
      loadFindings: app.findings,
      islands: () => state.islands,
      realtime: runtime.realtime,
      rateLimitStore: appRuntime?.rateLimitStore ?? runtime.rateLimitStore,
      appRoutes: plainRoutes(appRuntime?.routes),
      images: appRuntime?.images,
      refresh,
    },
  );

  // The app's `apps/<app>/runtime.ts`, composed exactly as `runRole` composes a caller's
  // `runtime`: the replica scope in front, the app's own middleware behind it. Before this the
  // first argument was `undefined` here and an app's middleware reached no development process.
  const replicaOverride = replicaOverrides(appRuntime, services.db, options.env);
  const running = await startRoles({
    roles,
    onListen: (bound) => {
      url = dialableUrl(bound);
    },
    port: options.port,
    // Dev-mode whatever the interface: a wider bind is still a development process.
    ...(options.hostname === undefined ? {} : { http: { dev: true, hostname: options.hostname } }),
    ...(options.tls === undefined ? {} : { tls: options.tls }),
    // `serve.ts`'s expression, called rather than restated: `METRICS_PORT` was read in the
    // container and ignored here, so the scrape port an operator moved was the one port `x dev`
    // could not move — and the second `x dev` on a box died binding the hardcoded 9090.
    metricsPort: metricsPortFor(options.env, options.port),
    buildId,
    runtime,
    routes,
    env: options.env,
    // Read from `app.config.ts` rather than threaded through `DevOptions`: `x dev` and `serve.ts`
    // must not be able to disagree about where the app's sign-in page is.
    signInPath: await loadSignInPath(options.root),
    // The same seam `serve.ts` passes: the app's own error page is a FILE under this root.
    root: options.root,
    // The `/_x` shell, the harness's frame and the app's own error pages — the inline bodies this
    // process serves; the app's surfaces, brand included, are hashed files `'self'` admits.
    inlineStyles: [await devShellStyle(), FRAME_STYLE, ...inlineStyles],
    inlineScripts: [
      theme.cspSource,
      ...(speculation === undefined ? [] : [speculation.cspSource]),
      ...(zone === undefined ? [] : [zone.cspSource]),
    ],
    // The overlay renders this request's own loops under the error it is already showing.
    // `serve.ts` boots through the same `startRoles` and passes nothing (axiom 6).
    devNotices: (ctx: RequestContext): readonly OverlayNotice[] =>
      statements.repeatsFor(asCtx(ctx)).map(loopFacts).map(loopNotice),
    // The overlay is a page too: the tab that shows an error leaves it with the save that repairs it.
    ...(refresh === undefined ? {} : { devHead: refresh.tag }),
    // The read-replica scope, opened per request. Absent for every app that names no
    // `DATABASE_REPLICA_URL` — which is every embedded boot by construction, since PGlite has no
    // standby — so this key does not exist on a homework app's boot at all.
    ...(replicaOverride === undefined ? {} : { overrides: replicaOverride }),
  }).catch(async (error: unknown): Promise<never> => {
    // The web role's bind, the one listener of this boot that throws Bun's bare error: the preflight
    // found the port free, and the boot took seconds to reach it.
    if (!isAddressInUse(error)) throw error;
    const hostname = options.hostname ?? DEV_BINDING.hostname;
    throw await portTakenError({ port: options.port, hostname });
  });
  acquired.push(() => running.stop());
  roles = running.roles;

  // Told from `onReload` alone: it is called once this process serves the generation, and never for a
  // restart. The tabs have not been ready since the save, and find the fresh process by themselves.
  const onReload = (file: string, durationMs: number): void => {
    const tabs = refresh?.land(file, waitsFor()) ?? { tabs: 0, waitsFor: [] };
    options.onReload?.(file, durationMs, tabs);
  };
  const onFailed = (finding: Finding): void => {
    refresh?.fail(waitsFor());
    options.onFailed?.(finding);
  };
  const told = { onStart: refresh?.take, onReload, onFailed };
  const rebuild = devRebuilder({ ...options, ...told }, state, isr, () => running.refreshDevices());
  // Watched one directory at a time, so an ignored one costs no descriptor at all — `dev-watch.ts`
  // decides which, from the app's own `.gitignore`. A recursive watch on the root registered one
  // inotify descriptor per directory in the tree, `.git/`, `node_modules/` and the `.x/` this
  // process writes to included, and filtered the events afterwards.
  const watcher = watchTree({ root: options.root, onChange: rebuild, onSave: refresh?.touch });

  return {
    url,
    services,
    roles,
    mcp: mcpPath,
    mcpPaths,
    get buildId(): string {
      return stamped ?? state.manifest.buildId;
    },
    // A getter, not a snapshot: `--json` must show the reload that just failed and the loop the
    // last request tripped.
    get findings(): readonly Finding[] {
      return findings();
    },
    running,
    runtime,
    panels,
    // The boot's own unwind list IS the stop list — one list, so the two cannot drift — plus the
    // watcher. Every step runs and the first failure is rethrown (`releaseOrThrow`): one refused
    // role stop used to leave PGlite's lock held for the next `x dev`. Newest first: the watcher,
    // the roles, ISR, the statement ledger and the exporter (after the roles, so an in-flight
    // request still has both), then the services.
    stop: () => releaseOrThrow([...acquired, () => watcher.close()]),
  };
}
