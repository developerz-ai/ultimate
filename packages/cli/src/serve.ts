// What a container starts: the role, the port and the interface — the same boot `x dev` runs,
// minus the watcher, `/_x` and `dev: true`.
//
// `apps/web/server.ts` is three lines that call `runRole`, so the boot a production process
// performs is framework code with tests rather than app code the author has to get right — and it
// is the SAME code `x dev` runs, minus the watcher, minus `/_x`, minus `dev: true`. The only
// production-shaped decisions live here: which role, which port, and which interface — every one by
// default, because a container is reached through a port mapping.

import {
  assertNoDevSecretsOutsideLocal,
  frameworkVersion,
  logger,
  supervisedChild,
} from '@ultimat3/core';
import { assertNoSchemaDrift, checkDrift, migrate } from '@ultimat3/db';
import { loadAppRuntime } from './app-runtime';
import { bootFailed } from './boot-failed';
import { acceptCreatedTables } from './db-accept-created';
import { type BootedHold, holdWhileBooting } from './hold';
import { rolePorts, startMetricsEndpoint } from './metrics-endpoint';
import { readMigrations } from './migrations';
import { resolveServices } from './runtime-bindings';
import { startQueueWithBoot } from './runtime-boot-ports';
import { containerBinding, metricsPortFor, portFromEnv, roleFromEnv } from './serve-env';
import type { MigratedApp, ServedApp, ServeOptions, StartedApp } from './serve-types';

export {
  assertRoleDeclared,
  CONTAINER_BINDING,
  configureReporting,
  containerBinding,
  DEFAULT_PORT,
  ERROR_DSN_KEY,
  hostnameFromEnv,
  metricsPortFor,
  metricsPortFromEnv,
  portFromEnv,
  roleFromEnv,
} from './serve-env';
export type { MigratedApp, ServedApp, ServeOptions, StartedApp } from './serve-types';

/**
 * The release phase, as a role. `migrate` is not a server: it applies the app's own migrations
 * through `@ultimat3/db`'s ledger — advisory lock, per-migration checksum, app-version fence — and
 * exits, so a platform that runs one container to completion before the rest start (Heroku's
 * release phase, a compose `service_completed_successfully`, a Kubernetes Job) has exactly one
 * thing to run and no framework-specific flag to learn.
 *
 * It boots the queue, not the whole runtime: this role touches the database and nothing else, and
 * `startQueue` is what installs `db()` for `migrate()` to find.
 *
 * The drift check is the post-condition, and it lives here rather than in `cmd-db.ts` for the same
 * reason the migrator does: it needs the connection this function opened, and a developer and a
 * release phase must not verify different things. It is **returned, never thrown** — the role's
 * contract is "apply every migration, then exit", and a schema difference after a clean apply is a
 * diagnostic, not a failed migration. `x db migrate` is where it is actionable, so `x db migrate`
 * is what fails on it.
 */
export async function runMigrations(options: ServeOptions): Promise<MigratedApp> {
  // `'apply'`, never the stamp-first default: this IS the step that applies, and an operator
  // re-running it is how a dropped framework table comes back.
  const services = resolveServices(options.root, options.env);
  const queue = await startQueueWithBoot(services, options.runtime, options.env, 'apply');
  try {
    const migrations = await readMigrations(options.root);
    // PGlite with `database.rowSecurity`: the app's migrations run as `x_migrator` for their scope.
    // Behind `await import()` and only embedded: a container's migrate graph never loads it.
    const release =
      services.db.mode === 'embedded'
        ? await (await import('./row-security-boot')).migrateAsMigrator(options.root)
        : undefined;
    const report = await migrate({
      migrations,
      ...(options.env['APP_VERSION'] === undefined
        ? {}
        : { appVersion: options.env['APP_VERSION'] }),
    }).finally(() => release?.());
    logger.info('ultimate migrate applied', {
      applied: report.applied.length,
      available: migrations.length,
      appVersion: report.appVersion,
    });
    // Every migration above has just been applied, so a `create table` in one of them is proof
    // the app owns that relation — and a snapshot records only what ENTITIES declare, so without
    // this a hand-written table is `unexpected-table` on this deploy and on every deploy after it
    // (issue #345). Only that one difference, only for a name a migration's SQL creates.
    const drift = acceptCreatedTables(await checkDrift({ migrations }), migrations);
    // Logged with the first difference, not just a count: a release phase's log is the only place
    // an operator sees this, and "3 differences" names nothing to act on.
    if (!drift.ok) {
      logger.warn('ultimate migrate drift', {
        differences: drift.differences.length,
        cause: drift.differences[0]?.cause,
        fix: drift.differences[0]?.fix,
      });
    }
    return { kind: 'migrated', role: 'migrate', report, drift };
  } finally {
    await queue.stop();
  }
}

/**
 * Release what a boot acquired before it failed, newest first.
 *
 * Every failure here is swallowed, because the step that refused to start is the one worth
 * reporting — the same rule `startRoles`' own rollback runs by. Without it a throw between
 * `startServices` and `startRoles` left the Postgres pool, the queue and the OTLP exporter running
 * in a process whose caller has already given up: `x dev` and the container both retry the boot,
 * and the second attempt met a `.x/pgdata` the first one still held.
 */
export async function releaseBoot(
  acquired: readonly (() => void | Promise<void>)[],
): Promise<void> {
  for (const release of [...acquired].reverse()) {
    try {
      await release();
    } catch {
      // Deliberately empty: see above.
    }
  }
}

/**
 * Boot order is `x dev`'s, for the reason `x dev` gives: services, then the app's own modules
 * (importing them IS the registration), then the role that serves what they registered. The route
 * table is the same three contributions minus the dashboard — a `/_x` in production would expose
 * the app's policy matrix, its outbox and its spans to the internet.
 */
/**
 * A caller's `runtime` wins; with none, the app's own `apps/<app>/runtime.ts` is what this boot
 * reads — the SAME file `x dev` reads — so the two boots compose one middleware chain, one
 * rate-limit store, one ISR store, rather than a development set and a production set. Resolved
 * ONCE, at each public entry, so every reader below (`startServices`, `startQueue`, the asset and
 * ISR seams, the replica override) sees one object: a per-read fallback would be the partial read
 * this repository names as its most repeated defect.
 */
export async function withAppRuntime(options: ServeOptions): Promise<ServeOptions> {
  if (options.runtime !== undefined) return options;
  const runtime = await loadAppRuntime(options.root);
  return runtime === undefined ? options : { ...options, runtime };
}

export function serveApp(input: ServeOptions): Promise<ServedApp> {
  return serveAppBound(input);
}

/** Where a supervised child's own scrape listener lives: loopback, a port the kernel picks. */
const CHILD_METRICS = { port: 0, hostname: '127.0.0.1' } as const;

/**
 * `serveApp`, telling `onBound` the scrape listener's base once the roles are up — what a
 * supervised child reports as `ready`. A child's listener is loopback on an ephemeral port: the
 * supervisor owns `METRICS_PORT` for the container and merges each child's scrape behind it.
 */
async function serveAppBound(
  input: ServeOptions,
  onBound?: (metricsUrl: string) => void,
): Promise<ServedApp> {
  // FIRST, before any service starts: a production process on a key this framework publishes is
  // refused, rather than reported by `x doctor` and served anyway (plan 101, slices 01 e and 12 h).
  // The storage twin is `startStorage`'s own `LocalDiskUnsafeError`, one step later, where the
  // disk is chosen.
  assertNoDevSecretsOutsideLocal({ env: input.env });
  const resolved = await withAppRuntime(input);
  const role = resolved.role ?? roleFromEnv(resolved.env);
  // The role resolved here is the one every later reader of the env asks — the worker's pool
  // sizing, its start re-check, `postgresClient` — as `supervise-run.ts` hands a child its `ROLE`:
  // `role: 'worker'` with `ROLE` unset was otherwise sized and pooled as `web`.
  const options = { ...resolved, env: { ...resolved.env, ROLE: role } };
  // The scrape listener before ANY boot work — the services, the app's modules, the island build —
  // so a cold pod answers `/metrics` (and the chart's startup probe on it) while it boots. It was
  // opened inside `startRoles`, after all of that, so `_helpers.tpl`'s "FIRST" was not true.
  const port = options.port ?? portFromEnv(options.env);
  const child = supervisedChild(options.env) !== undefined;
  const metrics = startMetricsEndpoint({
    port: child ? CHILD_METRICS.port : metricsPortFor(options.env, port, options.metricsPort),
    hostname: child
      ? CHILD_METRICS.hostname
      : containerBinding(options.env, options.hostname).hostname,
    role,
    // Opened before the roles are, so the check `startRoles` makes is made here: adopted, the
    // listener is never re-checked, and one on the web or sync port would take it first.
    reserved: rolePorts(port, [role]),
  });
  // Everything acquired from here down, in order, so a throw anywhere below gives it all back.
  const acquired: (() => void | Promise<void>)[] = [() => metrics.stop()];
  try {
    // Behind `await import()`: `ROLE=migrate` runs in this module too, applies SQL files and
    // exits, and the services and the role boot are ~240 modules it never calls
    // (`serve-graph.test.ts` pins the count each role is left with).
    const { bootServing } = await import('./serve-boot');
    const app = await bootServing({ options, role, acquired, metrics });
    onBound?.(metrics.url);
    return app;
  } catch (error) {
    await releaseBoot(acquired);
    throw error;
  }
}

/**
 * What `apps/web/server.ts` calls. Returns for `migrate` — the process is meant to exit — and
 * holds for every other role until core's drain completes, so SIGTERM from a rolling restart takes
 * the three-phase path (stop accepting, finish in-flight, close) instead of killing a query.
 *
 * A boot that fails rejects, and is said first: one `fatal` line with the role, code, cause and
 * fix (`boot-failed.ts`), which is all an entry that does not catch it prints.
 */
export async function runRole(input: ServeOptions): Promise<StartedApp> {
  const told = { already: false };
  try {
    return await startRole(input, told);
  } catch (error) {
    throw bootFailed(error, {
      role: input.role ?? input.env['ROLE'] ?? 'web',
      said: told.already,
    });
  }
}

/** `told.already` is set once a supervised child has said its own refusal. */
async function startRole(input: ServeOptions, told: { already: boolean }): Promise<StartedApp> {
  // The role FIRST: a bad `ROLE` is refused before the root is read at all, so a boot that was
  // always going to fail creates nothing under it — the same order `resolveServices` is held to.
  const role = input.role ?? roleFromEnv(input.env);
  const options = await withAppRuntime(input);
  // How many processes this container runs (`ULTIMATE_PROCESSES`), decided once, by the process
  // the platform started — never by a child it spawned (`ULTIMATE_CHILD`), which serves as one.
  // More than one: this process supervises and never boots the app itself.
  if (supervisedChild(options.env) === undefined) {
    const boot = await import('./supervise-boot');
    const count = await boot.processCountFor(options, role);
    boot.logProcessCount(count, role);
    if (count.count > 1) {
      const { runSupervised } = await import('./supervise-run');
      process.exit(await runSupervised(options, role, count.count));
    }
  }
  if (role === 'migrate') {
    const migrated = await runMigrations({ ...options, role });
    // The release phase has one channel — the exit code — so drift is thrown here rather than
    // returned. `x db migrate` calls the same `runMigrations` and renders every difference as a
    // finding before exiting non-zero; a container that logged one and exited 0 would let the
    // deploy roll on over a schema nobody can reconstruct, which is the failure drift exists for.
    assertNoSchemaDrift(migrated.drift);
    return migrated;
  }
  // The drain's handlers BEFORE the boot (`holdWhileBooting`): the worker claims inside
  // `startRoles`, so a SIGTERM during boot has to be a drain of what started, never Bun's kill.
  // `exit` because this is the one entry point with nothing above it: `bin.ts` ends in
  // `process.exit(code)` and `apps/web/server.ts` — which is what awaits this — does not. One
  // non-unref'd interval anywhere in the app then holds an event loop that has nothing left to do,
  // until `terminationGracePeriodSeconds` runs out and the kubelet SIGKILLs a drained process.
  //
  // A worker also retires on SIGUSR2 (`serve-retire.ts`) — armed before the boot for the same
  // reason: Bun's default for an unhandled SIGUSR2 ends the process, and a `preStop` may land
  // while the pod still boots. The retire ends in the same drain, so the same hold exits 0.
  // Behind `await import()`, as the serving graph is: `ROLE=migrate` never loads it.
  const retire = role === 'worker' ? (await import('./serve-retire')).armWorkerRetire() : undefined;
  // A supervised child's link, before the boot as the drain's handlers are: a SIGTERM during the
  // boot is acknowledged too, and a supervisor that dies mid-boot still takes this child with it.
  const link =
    supervisedChild(options.env) === undefined
      ? undefined
      : (await import('./supervise-child')).linkToSupervisor(options.env);
  let booted: BootedHold<ServedApp>;
  try {
    booted = await holdWhileBooting(
      'serve',
      () => serveAppBound({ ...options, role }, (metricsUrl) => link?.ready(metricsUrl)),
      {
        exit: (code) => {
          retire?.disarm();
          link?.gone(code);
          process.exit(code);
        },
      },
    );
  } catch (error) {
    retire?.disarm();
    // Said as this child, and `fatal` for a refusal no restart can fix (`supervise-child.ts`).
    link?.refused(error);
    told.already = link !== undefined;
    throw error;
  }
  const { app, hold } = booted;
  retire?.adopt(app.running.worker);
  logger.info('ultimate started', {
    role: app.role,
    url: app.url,
    buildId: app.buildId,
    // `nats(connecting)` on a role that only publishes is a served pod with the bus down;
    // `ultimate bus` is logged with `nats(up)` when the dial lands.
    bus: app.bus,
    // `buildId` is the app's; this is which framework release booted it — the same fact the
    // monitor's `framework_version` tag and `target_info`'s label carry.
    frameworkVersion: frameworkVersion(),
  });
  await hold();
  return app;
}
