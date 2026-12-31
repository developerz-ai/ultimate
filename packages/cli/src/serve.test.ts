import { expect, test } from 'bun:test';
// why: Bun has no directory probe — `Bun.file().exists()` answers false for a directory.
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises'; // why: Bun has no recursive remove, only a per-file delete.
// why: Bun exposes no path-join primitive; the fixture is joined to this file's directory.
import { join } from 'node:path';
import { errorGroupsSink, memoryErrorGroupsStore } from '@ultimat3/admin/error-groups';
import type { ErrorReport } from '@ultimat3/core';
import {
  chainErrorReporters,
  defineConfig,
  errorReportersOf,
  InternalError,
  installedErrorReporter,
  isSentryErrorReporter,
  logger,
  memoryErrorReporter,
  ROLES,
  reportError,
  resetErrorReporting,
  sentryErrorReporter,
  sentryTransport,
} from '@ultimat3/core';
import { installErrorReporter } from '@ultimat3/core/adapter';
import { DEFAULT_METRICS_PORT } from './metrics-endpoint';
import { processRoot } from './process-root-fixture';
import {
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
  releaseBoot,
  roleFromEnv,
  runRole,
  serveApp,
  withAppRuntime,
} from './serve';
import type { ThrownShape } from './thrown-by-fixture';
import { thrownBy } from './thrown-by-fixture';

test('ROLE defaults to web and accepts every real role', () => {
  expect(roleFromEnv({})).toBe('web');
  for (const role of ['web', 'sync', 'worker', 'scheduler', 'replicator', 'migrate'] as const) {
    expect(roleFromEnv({ ROLE: role })).toBe(role);
  }
});

test('an unknown ROLE is refused with the run that fixes it, never defaulted to web', () => {
  const thrown: ThrownShape = thrownBy(() => roleFromEnv({ ROLE: 'wroker' }));
  expect(thrown.code).toBe('X_ROLE_UNKNOWN');
  expect(thrown.cause).toContain('wroker');
  expect(thrown.fix).toContain('ROLE=web');
});

test('PORT is bound as the platform injected it', () => {
  expect(portFromEnv({ PORT: '8080' })).toBe(8080);
  // A PaaS that sets an empty PORT means "you choose"; a missing one means the same.
  expect(portFromEnv({})).toBe(DEFAULT_PORT);
  expect(portFromEnv({ PORT: '  ' })).toBe(DEFAULT_PORT);
  // 0 is the kernel picking one, which is what a test wants and a platform never sends.
  expect(portFromEnv({ PORT: '0' })).toBe(0);
});

test('a PORT that is not a port fails the boot instead of silently becoming 3000', () => {
  // `Number.parseInt` reads every one of these as a number, which is how a process comes up on a
  // port the platform is not routing to and fails a health probe with nothing in the log.
  for (const value of ['80abc', 'auto', '70000', '-1', '3000.5']) {
    const thrown: ThrownShape = thrownBy(() => portFromEnv({ PORT: value }));
    expect(thrown.code).toBe('X_PORT_INVALID');
    expect(thrown.cause).toStartWith(`PORT holds a value of ${value.length} characters `);
  }
});

test('METRICS_PORT is its own knob, so moving the app port does not move the scrape', () => {
  expect(metricsPortFromEnv({})).toBe(DEFAULT_METRICS_PORT);
  expect(metricsPortFromEnv({ PORT: '8080' })).toBe(DEFAULT_METRICS_PORT);
  expect(metricsPortFromEnv({ METRICS_PORT: '9464' })).toBe(9464);
});

test('a METRICS_PORT that is not a port names ITSELF, or the fix line edits the wrong var', () => {
  const thrown: ThrownShape = thrownBy(() => metricsPortFromEnv({ METRICS_PORT: 'auto' }));
  expect(thrown.code).toBe('X_PORT_INVALID');
  expect(thrown.cause).toStartWith('METRICS_PORT holds ');
  expect(thrown.fix).toContain('METRICS_PORT=9090');
});

// The bug this guards: `serve.ts` computed this inline and `cmd-dev.ts` passed nothing, so
// `METRICS_PORT` was honoured in the container and ignored by `x dev` — the dev/prod parity break
// `role-start.ts`'s own header forbids. One expression, both callers.
test('metricsPortFor is the one answer both the container and x dev read', () => {
  expect(metricsPortFor({}, 3000)).toBe(DEFAULT_METRICS_PORT);
  expect(metricsPortFor({ METRICS_PORT: '9464' }, 3000)).toBe(9464);
  // An in-process caller asking for an ephemeral app port is a test, and a test that grabbed the
  // fixed 9090 would fail the next suite booting beside it.
  expect(metricsPortFor({}, 0)).toBe(0);
  // An environment that names the port still wins at port 0 — that is the deploy talking.
  expect(metricsPortFor({ METRICS_PORT: '9464' }, 0)).toBe(9464);
  // An explicit override outranks both.
  expect(metricsPortFor({ METRICS_PORT: '9464' }, 0, 9999)).toBe(9999);
});

test('a container binds every interface, and dev does not', () => {
  expect(CONTAINER_BINDING).toEqual({ dev: false, hostname: '0.0.0.0' });
});

// `runRole` had exactly one binding, and it was `0.0.0.0`. An app whose auth mode is "nobody logs
// in, one implicit actor" must refuse a public interface — so it could not run in a container at
// all. `HOST` is read the way `PORT` is, and the option overrides it the way `port` does.
test('HOST selects the interface a role binds; unset or blank is every interface', () => {
  expect(hostnameFromEnv({})).toBe('0.0.0.0');
  expect(hostnameFromEnv({ HOST: '' })).toBe('0.0.0.0');
  expect(hostnameFromEnv({ HOST: '   ' })).toBe('0.0.0.0');
  expect(hostnameFromEnv({ HOST: ' 127.0.0.1 ' })).toBe('127.0.0.1');
});

test('the binding a role starts with is dev: false on the resolved host, and the option wins', () => {
  expect(containerBinding({})).toEqual(CONTAINER_BINDING);
  expect(containerBinding({ HOST: '127.0.0.1' })).toEqual({ dev: false, hostname: '127.0.0.1' });
  expect(containerBinding({ HOST: '0.0.0.0' }, '::1')).toEqual({ dev: false, hostname: '::1' });
});

// The app's `apps/<app>/runtime.ts`, resolved ONCE per public entry: a caller's own `runtime` wins,
// the file fills in when none was passed, and a root with no `apps/` at all is handed back as is.
test('withAppRuntime reads apps/<app>/runtime.ts only when the caller passed no runtime', async () => {
  const root = processRoot(join(import.meta.dir, '..', '.serve-runtime-fixture'));
  await rm(root, { recursive: true, force: true });
  try {
    await Bun.write(
      join(root, 'apps/web/runtime.ts'),
      'export const runtime = { middleware: [async (_ctx, next) => next()] };\n',
    );
    const found = await withAppRuntime({ root, env: {} });
    expect(found.runtime?.middleware).toHaveLength(1);

    const own = { middleware: [] };
    expect((await withAppRuntime({ root, env: {}, runtime: own })).runtime).toBe(own);

    const bare = { root: '/nonexistent-app-root', env: {} };
    expect(await withAppRuntime(bare)).toBe(bare);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runRole refuses a bad ROLE before it starts a single service', async () => {
  // The root does not exist: reaching it at all would mean the role was resolved too late, after
  // `resolveServices` had already created `.x/` somewhere it had no business creating it.
  await expect(runRole({ root: '/nonexistent-app-root', env: { ROLE: 'webb' } })).rejects.toThrow(
    'X_ROLE_UNKNOWN',
  );
});

test('every report a container sends is tagged with the build id this boot computed', () => {
  const reporter = memoryErrorReporter();
  installErrorReporter(reporter);
  configureReporting({}, 'build-abc');
  reportError(new InternalError({ cause: 'boom', fix: 'x doctor --json' }), { source: 'http' });

  // `x-ultimate-build` and the release a monitor groups by are ONE identity, not two.
  expect((reporter.events[0] as ErrorReport).release).toBe('build-abc');
  resetErrorReporting();
});

const DSN = { [ERROR_DSN_KEY]: 'https://public@monitor.example.invalid/7' };

/** A `fetch` that records each envelope body: one entry is one send to a monitor. */
const recordingFetch = (sent: string[]) =>
  ((_url: string | URL | Request, init?: RequestInit) => {
    sent.push(String(init?.body ?? ''));
    return Promise.resolve(new Response());
  }) as typeof globalThis.fetch;

/** Boot with `SENTRY_DSN`, raise one error, answer the warn codes logged and the reporters left. */
const bootAndReport = () => {
  const warned: string[] = [];
  const printWarning = logger.warn;
  logger.warn = (_line: string, fields?: Record<string, unknown>): void => {
    warned.push(String(fields?.['code']));
  };
  try {
    configureReporting(DSN, 'build-abc');
  } finally {
    logger.warn = printWarning;
  }
  reportError(new InternalError({ cause: 'boom', fix: 'x doctor --json' }), { source: 'http' });
  return { warned, members: errorReportersOf(installedErrorReporter()) };
};

test('an app with no reporter of its own gets the DSN transport, and a re-boot swaps it', () => {
  resetErrorReporting();
  configureReporting(DSN, 'build-abc');
  const [first] = errorReportersOf(installedErrorReporter());
  expect(first !== undefined && isSentryErrorReporter(first)).toBe(true);
  // A second boot in one process replaces its own transport rather than stacking a second one.
  configureReporting(DSN, 'build-abc');
  expect(errorReportersOf(installedErrorReporter())).toHaveLength(1);
  configureReporting({}, 'build-abc');
  expect(errorReportersOf(installedErrorReporter())).toEqual([]);
  resetErrorReporting();
});

// An app that installed its own Sentry transport (its own `beforeSend` scrubbing) and also set
// `SENTRY_DSN` used to be reported TWICE per error — once scrubbed by its transport, once raw by the
// boot's chained one. Its transport is the only one; its other sinks stay.
test("an app's own Sentry transport is the only one, so each error is sent once, scrubbed", () => {
  resetErrorReporting();
  const sent: string[] = [];
  const groups = memoryErrorReporter();
  const scrubbing = sentryErrorReporter({
    dsn: 'https://app@monitor.example.invalid/1',
    fetch: recordingFetch(sent),
    beforeSend: (event) => ({ ...event, scrubbed: true }),
  });
  installErrorReporter(chainErrorReporters(groups, scrubbing));
  const { warned, members } = bootAndReport();
  expect(members).toEqual([groups, scrubbing]);
  expect(warned).toEqual([]);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain('"scrubbed":true');
  expect(groups.events).toHaveLength(1);
  resetErrorReporting();
});

// A wrapper (`{ report }` adding a tag) is not recognisable by shape. Marked, it is the transport.
test('a wrapper marked with sentryTransport is the app transport: one send, no warning', () => {
  resetErrorReporting();
  const sent: string[] = [];
  const inner = sentryErrorReporter({
    dsn: 'https://app@monitor.example.invalid/1',
    fetch: recordingFetch(sent),
  });
  const wrapper = sentryTransport({
    report: (report: ErrorReport) =>
      inner.report({ ...report, meta: { ...report.meta, team: 'core' } }),
  });
  installErrorReporter(wrapper);
  const { warned, members } = bootAndReport();
  expect(members).toEqual([wrapper]);
  expect(warned).toEqual([]);
  expect(sent).toHaveLength(1);
  resetErrorReporting();
});

// Unmarked, the boot cannot tell the wrapper from a sink: it adds nothing — never a second,
// unscrubbed send — and says how to claim the DSN.
test('an unmarked app reporter keeps the boot transport out, and the boot says so once', () => {
  resetErrorReporting();
  const sent: string[] = [];
  const inner = sentryErrorReporter({
    dsn: 'https://app@monitor.example.invalid/1',
    fetch: recordingFetch(sent),
  });
  const wrapper = { report: (report: ErrorReport) => inner.report(report) };
  installErrorReporter(wrapper);
  const { warned, members } = bootAndReport();
  expect(members).toEqual([wrapper]);
  expect(warned).toEqual(['X_ERROR_REPORTER_DSN_UNCLAIMED']);
  expect(sent).toHaveLength(1);
  resetErrorReporting();
});

// A sink that keeps reports on the box is not a monitor: the DSN transport goes beside it. Before
// the local-sink mark, an app with `/admin/errors` and `SENTRY_DSN` lost its Sentry reporting.
test('local sinks (errorGroupsSink, a memory reporter) get the DSN transport chained beside them', () => {
  resetErrorReporting();
  const memory = memoryErrorReporter();
  const groups = errorGroupsSink({ store: memoryErrorGroupsStore() });
  installErrorReporter(chainErrorReporters(groups, memory));
  const { warned, members } = bootAndReport();
  expect(members).toHaveLength(3);
  expect(members.slice(0, 2)).toEqual([groups, memory]);
  const added = members[2];
  expect(added !== undefined && isSentryErrorReporter(added)).toBe(true);
  expect(warned).toEqual([]);
  expect(memory.events).toHaveLength(1);
  resetErrorReporting();
});

test('no DSN leaves the no-op reporter in place, so a laptop pages nobody', () => {
  resetErrorReporting();
  // Absent, empty and whitespace all mean "not configured" — a platform that injects an empty
  // string must not be read as a monitor at an empty URL.
  for (const env of [{}, { SENTRY_DSN: '' }, { SENTRY_DSN: '   ' }]) {
    expect(() => {
      configureReporting(env, 'build-abc');
    }).not.toThrow();
  }
  resetErrorReporting();
});

test('a malformed DSN fails the boot, because a monitor never connected looks like no failures', () => {
  const thrown: ThrownShape = thrownBy(() => {
    configureReporting({ [ERROR_DSN_KEY]: 'not-a-dsn' }, 'build-abc');
  });
  expect(thrown.code).toBe('X_ERROR_REPORTER_DSN_INVALID');
  resetErrorReporting();
});

// A boot that throws between `startServices` and `startRoles` used to leave the Postgres pool, the
// queue and the OTLP exporter running in a process whose caller has already given up — and both
// `x dev` and the container retry, so the second attempt met a `.x/pgdata` the first one held.
test('a failed boot releases what it acquired, newest first', async () => {
  const released: string[] = [];
  await releaseBoot([
    () => void released.push('services'),
    async () => void released.push('otlp'),
    () => void released.push('roles'),
  ]);
  expect(released).toEqual(['roles', 'otlp', 'services']);
});

test('a release that itself fails does not strand the ones acquired before it', async () => {
  const released: string[] = [];
  await releaseBoot([
    () => void released.push('services'),
    () => {
      throw new TypeError('stop() on a half-started exporter');
    },
    async () => void released.push('roles'),
  ]);
  // The step that refused to START is the failure worth reporting; a stop on the way out is not.
  expect(released).toEqual(['roles', 'services']);
});

// `roles` was validated (a closed set, never empty), documented as "which runtime roles this app
// runs", and read by nothing: an app declaring `roles: ['web']` booted a worker all the same.
test('a ROLE outside config.roles refuses to boot', async () => {
  const root = processRoot(join(import.meta.dir, '..', '.serve-roles-fixture'));
  await rm(root, { recursive: true, force: true });
  try {
    await Bun.write(
      join(root, 'app.config.ts'),
      "export const config = { name: 'roles-fixture', roles: ['web', 'sync'] };\n",
    );
    const env = { NODE_ENV: 'test', ULTIMATE_STATE_DIR: join(root, '.x') };
    const refused = await serveApp({ root, env, role: 'worker', port: 0, metricsPort: 0 }).then(
      () => expect.unreachable('a role the app does not declare booted'),
      (error: unknown) => error as ThrownShape,
    );
    expect(refused.code).toBe('X_CONFIG_INVALID');
    expect(refused.cause).toContain('ROLE=worker');
    expect(refused.cause).toContain('web, sync');
    // Either remedy, each pasteable: declare the role, or start one that is declared.
    expect(refused.fix).toContain("roles: ['web', 'sync', 'worker']");
    expect(refused.fix).toContain('ROLE=web bun apps/web/server.ts');
    // Refused before a single service: no state directory was created under the root.
    expect(existsSync(join(root, '.x'))).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('config.roles unset declares every role, and the release phase is never a declared process', () => {
  const unset = defineConfig({ name: 'roles-default' });
  for (const role of ROLES) assertRoleDeclared(role, unset);
  // No app.config.ts at all: nothing was declared, so nothing is refused.
  for (const role of ROLES) assertRoleDeclared(role, undefined);
  const webOnly = defineConfig({ name: 'roles-web', roles: ['web'] });
  assertRoleDeclared('web', webOnly);
  // `migrate` runs once and exits (`x db migrate`, the release phase): `roles` lists what RUNS.
  assertRoleDeclared('migrate', webOnly);
  expect(thrownBy(() => assertRoleDeclared('scheduler', webOnly)).code).toBe('X_CONFIG_INVALID');
});

// `roles: ['migrate']` is a valid declaration with no process to serve: "start a declared role"
// would name `ROLE=web`, the very role refused — the remedy is the config edit alone.
test('with no serving role declared, the fix is the declaration, never the refused ROLE again', () => {
  const migrateOnly = defineConfig({ name: 'roles-migrate', roles: ['migrate'] });
  const refused = thrownBy(() => assertRoleDeclared('web', migrateOnly));
  expect(refused.code).toBe('X_CONFIG_INVALID');
  expect(refused.fix).not.toContain('ROLE=');
  expect(refused.fix).toStartWith("defineConfig({ roles: ['migrate', 'web'] })   // ");
});
