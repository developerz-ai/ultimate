// What a container's environment decides about a boot: which role (and whether the app declares
// it), which port, which interface, and where errors are reported. Split from `serve.ts`, which re-exports every name here.

import type { AppConfig, ErrorReporter, Role } from '@ultimat3/core';
import {
  ConfigInvalidError,
  chainErrorReporters,
  configureErrorReporting,
  errorReportersOf,
  installedErrorReporter,
  isLocalErrorSink,
  isRole,
  isSentryErrorReporter,
  logger,
  ROLES,
  renderFixShellArg,
  sentryErrorReporter,
  tryResolveEnvironment,
  UltimateError,
} from '@ultimat3/core';
import { installErrorReporter } from '@ultimat3/core/adapter';
import { RoleUnknownError } from './errors';
import { DEFAULT_METRICS_PORT } from './metrics-endpoint';
import type { WebBinding } from './role-start';
import type { Env } from './runtime-bindings';
import { quoteArg } from './shell-quote';

export const DEFAULT_PORT = 3000;

/**
 * Every interface, which is what a role binds when nothing says otherwise: a container bound to
 * loopback is unreachable through its own port mapping. `HOST` and `ServeOptions.hostname` are the
 * two ways of saying otherwise — see `hostnameFromEnv`.
 */
export const CONTAINER_BINDING: WebBinding = { dev: false, hostname: '0.0.0.0' };

/**
 * The interface the `web` and `sync` roles bind, and the metrics endpoint with them (`WebBinding`
 * is one decision). Read the way `PORT` is: empty or whitespace is the default.
 *
 * Exists because a container had exactly one binding, `0.0.0.0`, and an app whose auth mode is
 * "nobody logs in, one implicit actor" must refuse a public interface — so it could not run in a
 * container at all. `HOST=127.0.0.1` is unreachable through `docker run -p` (the proxy connects to
 * the container's bridge address, never its loopback); it is reachable where the container shares
 * the host's network namespace (`--network host`), or through a sidecar and `ssh -L` inside it —
 * which is the exposure such an app wants. Not `HOSTNAME`: Docker sets that to the container id.
 */
export function hostnameFromEnv(env: Env): string {
  const raw = env['HOST']?.trim();
  return raw === undefined || raw.length === 0 ? CONTAINER_BINDING.hostname : raw;
}

/** What `serveApp` hands `startRoles`: the caller's hostname, else `HOST`, else every interface. */
export const containerBinding = (env: Env, hostname?: string): WebBinding => ({
  dev: false,
  hostname: hostname ?? hostnameFromEnv(env),
});

/**
 * `ROLE` is the one knob one image exposes. Validated rather than defaulted: a typo that fell back
 * to `web` would start a process that serves nothing the operator asked for and reports healthy.
 * Empty or blank is unset, read the way `PORT` and `HOST` are — not a role name nobody typed.
 */
export function roleFromEnv(env: Env): Role {
  const raw = env['ROLE']?.trim();
  const role = raw === undefined || raw.length === 0 ? 'web' : raw;
  if (!isRole(role)) throw new RoleUnknownError({ role, known: ROLES });
  return role;
}

/**
 * May this app run `role`? The ONE answer the container's `ROLE` (`assertRoleDeclared`) and
 * `x dev`'s selection (`rolesDeclaredForDev`, `role-select.ts`) both ask, by the rule below.
 */
export function roleDeclared(role: Role, config: AppConfig | undefined): boolean {
  return config === undefined || role === 'migrate' || config.roles.includes(role);
}

/**
 * Throws `X_CONFIG_INVALID` when `role` is absent from `config.roles`. Unset, `roles` is every
 * role (core's default), so an app that never wrote the key boots each one as it always did; so
 * does a root with no `app.config.ts`. `migrate` is never refused: it is the release phase — run
 * once, then exit — not a process the app "runs", and an app listing `['web', 'worker']` still has
 * migrations to apply.
 */
export function assertRoleDeclared(role: Role, config: AppConfig | undefined): void {
  if (roleDeclared(role, config)) return;
  if (config === undefined) return;
  const declared = config.roles.map((name) => `'${name}'`);
  // Members of core's closed `ROLES` set (`defineConfig` refused the rest, `roleFromEnv` the
  // env's), screened all the same: a fix is pasted, and the guard reads the call, not the proof.
  const runnable = config.roles.find((name) => name !== 'migrate');
  const roles = `roles: [${[...declared, `'${role}'`].join(', ')}]`;
  throw new ConfigInvalidError({
    cause: `ROLE=${role} is not a role this app declares: roles in app.config.ts lists ${config.roles.join(', ')}`,
    // `roles: ['migrate']` declares no process to serve: the edit is then the only remedy.
    fix:
      runnable === undefined
        ? `defineConfig({ ${roles} })   // in app.config.ts: migrate is the release phase, never a serving process`
        : `ROLE=${renderFixShellArg(runnable, '<role>')} bun apps/web/server.ts   # a declared role — or declare this one in app.config.ts: ${roles}`,
    meta: { key: 'roles', role, declared: [...config.roles] },
  });
}

/**
 * Every PaaS injects `PORT` and expects the process to bind exactly it. Defaulting past a value
 * that will not parse is how a deploy comes up on 3000, fails the platform's health probe, and
 * reports nothing an operator can act on.
 */
export class PortInvalidError extends UltimateError {
  /** `name` so the scrape port reports itself; the code stays one, because the fault is one. */
  constructor(input: {
    value: string;
    name?: string;
    /** An `x` command on a checkout, where an env file holds the value and no container is run. */
    local?: boolean;
  }) {
    const name = input.name ?? 'PORT';
    const example = quoteArg(`${name}=${name === 'PORT' ? 3000 : 9090}`);
    super({
      code: 'X_PORT_INVALID',
      // Never the value: what was pasted there by mistake may be a secret, and a log keeps this.
      cause: `${name} holds a value of ${input.value.length} characters that is not a TCP port number between 0 and 65535`,
      fix:
        input.local === true
          ? `grep -Hno -e ${quoteArg(`^${name}=`)} .env*   # write a port there, ${example} say; in none of them, your shell has it: unset ${name}`
          : `docker run -e ${example} my-app:latest`,
    });
  }
}

/** A checkout names development or test, or nothing; the image names production. */
const isCheckout = (env: Env): boolean => {
  const environment = tryResolveEnvironment({ env });
  return environment === 'development' || environment === 'test';
};

/**
 * `Number.parseInt` would read `80abc` as 80, and `Number` reads `0x1F90` as 8080 and `8e3` as
 * 8000, so the whole string has to be decimal digits — a port spelled any other way is a deploy
 * that binds somewhere nobody wrote down.
 */
function portValue(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim().length === 0) return fallback;
  const port = Number(raw.trim());
  if (!/^\d+$/.test(raw.trim()) || !Number.isInteger(port) || port < 0 || port > 65_535)
    throw new PortInvalidError({ value: raw, name, local: isCheckout(env) });
  return port;
}

/** Every PaaS injects `PORT` and routes traffic to exactly it. */
export function portFromEnv(env: Env): number {
  return portValue(env, 'PORT', DEFAULT_PORT);
}

/**
 * The scrape port, deliberately its own env var and not `PORT + n`: an operator who moves the app
 * port must not silently move the port their Prometheus is configured against, and the roles that
 * set no `PORT` at all — `worker`, `scheduler`, `replicator` — still need this one.
 */
export function metricsPortFromEnv(env: Env): number {
  return portValue(env, 'METRICS_PORT', DEFAULT_METRICS_PORT);
}

/**
 * The scrape port a boot uses, given the app port it already resolved. One expression, and it is
 * exported because `x dev` is the second caller: `cmd-dev.ts` passed no `metricsPort` at all, so
 * `METRICS_PORT` was honoured in the container and ignored on a laptop — the dev/prod parity break
 * `role-start.ts`'s own header forbids, and a second copy of this rule would be the same break
 * one edit later.
 *
 * An in-process caller asking for an ephemeral app port is a test, and a test that grabbed the
 * fixed 9090 would fail the next suite to boot beside it. An environment that names the port still
 * wins — that is the deploy talking.
 */
export const metricsPortFor = (env: Env, port: number, override?: number): number =>
  override ?? (port === 0 && env['METRICS_PORT'] === undefined ? 0 : metricsPortFromEnv(env));

/**
 * The one env var that turns error monitoring on, and the only vendor-shaped name in the boot
 * path. Not a platform primitive (axiom 7): the value is a URL to whatever the operator runs, the
 * wire format behind it is documented and self-hostable, and `SENTRY_DSN` is what every monitor
 * that speaks it already documents — inventing a second spelling would mean an operator's existing
 * tooling sets a variable this framework ignores. Exactly the precedent
 * `OTEL_EXPORTER_OTLP_ENDPOINT` already sets in `docker/helm/values.yaml`.
 */
export const ERROR_DSN_KEY = 'SENTRY_DSN';

/** The transport the LAST `configureReporting` chained, so a second boot swaps it, never adds. */
let vendor: ErrorReporter | undefined;

/**
 * Logged, never thrown: `SENTRY_DSN` is set and the app installed reporters that are neither its
 * marked Sentry transport nor local sinks — so the boot adds none, and says how to mark them.
 */
export class ErrorReporterDsnUnclaimedError extends UltimateError {
  constructor(reporters: number) {
    super({
      code: 'X_ERROR_REPORTER_DSN_UNCLAIMED',
      cause: `${ERROR_DSN_KEY} is set and the app installed ${String(reporters)} error reporter(s) marked neither as its Sentry transport nor as a local sink — one may already send to a monitor, so the boot adds no second transport and nothing is sent to that DSN`,
      fix: 'errorReporter: sentryTransport(yourWrapper)   // in apps/web/runtime.ts, around the reporter that wraps sentryErrorReporter — or localErrorSink(yourSink) when it keeps reports on the box, and the boot adds the DSN transport beside it',
      meta: { key: ERROR_DSN_KEY, reporters },
    });
  }
}

/**
 * Switch reporting on for this process, and answer the release of what it installed. Unset DSN
 * leaves the app's reporter — `runtime.ts`'s `errorReporter`, installed before `loadApp` — (or
 * core's no-op) in place, so a laptop and a CI run pay nothing and page nobody — and the release every
 * event carries is the build id this boot already computed, never a second identity for the deploy.
 *
 * The rule (v31): the boot adds its `SENTRY_DSN` transport beside the app's reporters when every
 * one of them is a LOCAL sink (`localErrorSink`: `errorGroupsSink`, `memoryErrorReporter`) — or
 * there are none. An app whose reporters include its own Sentry transport (`sentryErrorReporter`,
 * or a wrapper marked `sentryTransport`) keeps it as the only one: a boot that chained a second
 * beside it sent every error twice, once unscrubbed. Any other reporter is `{ report }` and might
 * be a transport, so the boot adds nothing beside it and logs `X_ERROR_REPORTER_DSN_UNCLAIMED`.
 */
export function configureReporting(env: Env, buildId: string): () => void {
  const dsn = env[ERROR_DSN_KEY]?.trim();
  const app = errorReportersOf(installedErrorReporter()).filter((member) => member !== vendor);
  // A malformed DSN throws here, at boot, rather than at the first outage: a monitor that was
  // never connected looks exactly like an app that never failed — checked even when the app's
  // reporters keep the boot from adding it, so a DSN that could never have connected is never silent.
  const built = dsn === undefined || dsn.length === 0 ? undefined : sentryErrorReporter({ dsn });
  const owned = app.some(isSentryErrorReporter);
  const unmarked = app.filter(
    (member) => !isSentryErrorReporter(member) && !isLocalErrorSink(member),
  );
  const next = owned || unmarked.length > 0 ? undefined : built;
  if (built !== undefined && !owned && unmarked.length > 0) {
    const unclaimed = new ErrorReporterDsnUnclaimedError(unmarked.length);
    logger.warn(unclaimed.format(), { code: unclaimed.code, ...unclaimed.meta });
  }
  vendor = next;
  configureErrorReporting({ release: buildId });
  // A frame ABOVE the app's: its release restores exactly the app's reporter, whatever stopped first.
  return installErrorReporter(chainErrorReporters(...app, ...(next === undefined ? [] : [next])));
}
