// The web or sync role's own port while it boots: `/healthz` from the process's liveness, `/readyz`
// 503, every other path 503 — so the pod's startup and liveness probes, which knock on THIS port,
// see a live pod that is not ready while it waits for the migrate step, never a closed socket that
// restarts it at the startup probe's budget. `bootRoles` stops it just before the role binds.

import type { HealthPayload, Role } from '@ultimat3/core';
import { markListening, readyzPayload, stringField, supervisedChild } from '@ultimat3/core';
import { isAddressInUse, rolePorts } from './metrics-endpoint';
import { RolePortInUseError } from './role-start';
import { livenessPayload } from './runtime-liveness';
import {
  type ListenerTls,
  ListenerTlsInvalidError,
  TLS_CERT_ENV,
  TLS_KEY_ENV,
} from './serve-env-tls';

export interface BootProbe {
  /** Idempotent, and synchronous: the port is free for the role's listener when this returns. */
  stop(): void;
}

export interface BootProbeInput {
  readonly role: Role;
  /** The app port; the sync role's listener is on `PORT + 1` (`rolePorts`). `0` opens none. */
  readonly port: number;
  readonly hostname: string;
  readonly tls?: ListenerTls;
  /**
   * Whose `ULTIMATE_CHILD` decides: a supervised child opens no probe. Defaults to the process's
   * own environment, which is where the supervisor wrote it.
   */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/** Seconds a client is told to come back after, while the pod boots. */
const RETRY_AFTER_S = '5';

function answer(payload: HealthPayload, role: Role): Response {
  return Response.json(
    { state: payload.body.state, ready: payload.body.ready, role },
    { status: payload.status, headers: { 'cache-control': 'no-store' } },
  );
}

/** OpenSSL's code alone: its message can quote the input, and the input can be a private key. */
const OPENSSL_CODE = /^ERR_OSSL_[A-Z0-9_]+$/;

/**
 * The FIRST place `TLS_CERT` / `TLS_KEY` reach OpenSSL, before `defineHttpConfig` judges them, so
 * a pair it refuses is `X_CONFIG_INVALID` here (both variables and the code, never the bytes)
 * rather than a bare `ERR_OSSL_*` with no fix. Any other failure is the bind's own.
 */
function servedWithTls<T>(serve: () => T): T {
  try {
    return serve();
  } catch (error) {
    const code = stringField(error, 'code');
    if (code === undefined || !OPENSSL_CODE.test(code)) throw error;
    throw new ListenerTlsInvalidError({
      name: `${TLS_CERT_ENV} or ${TLS_KEY_ENV}`,
      reason: `was refused by OpenSSL (${code}): the pair must be a PEM certificate and its own PEM private key`,
    });
  }
}

/**
 * A supervised child's pair, put to OpenSSL on a loopback port the kernel picks and closed at once:
 * the same refusal the probe gives, without touching the port its siblings share.
 */
function checkedTls(tls: ListenerTls): void {
  servedWithTls(() =>
    Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      tls: { cert: tls.cert, key: tls.key },
      fetch: () => new Response(null, { status: 404 }),
    }),
  ).stop(true);
}

/**
 * `undefined` for the roles whose probes knock on the metrics port — open before any boot work
 * (`serve.ts`) — for an ephemeral boot (a test), whose real port is not known yet, and for a
 * supervised child: a plain bind would refuse its siblings' `reusePort` listeners (EADDRINUSE,
 * measured), and a `reusePort` one would take a share of real traffic and answer it 503. The
 * container's probes go to the supervisor's `METRICS_PORT` instead; the child's TLS pair is still
 * judged here (`checkedTls`).
 */
export function openBootProbe(input: BootProbeInput): BootProbe | undefined {
  if (supervisedChild(input.env ?? process.env) !== undefined) {
    if (input.tls !== undefined) checkedTls(input.tls);
    return undefined;
  }
  const port = rolePorts(input.port, [input.role])[0]?.port;
  if (port === undefined) return undefined;
  const { role } = input;
  const serve = () =>
    Bun.serve({
      port,
      hostname: input.hostname,
      ...(input.tls === undefined ? {} : { tls: { cert: input.tls.cert, key: input.tls.key } }),
      fetch(request: Request): Response {
        const path = new URL(request.url).pathname;
        if (path === '/healthz') return answer(livenessPayload(), role);
        if (path === '/readyz') return answer(readyzPayload(), role);
        // Not served from a half-booted process: a request that reached a pod no probe called ready
        // is told to come back, never answered by a schema it cannot read yet.
        return Response.json(
          { state: 'starting', ready: false, role },
          { status: 503, headers: { 'cache-control': 'no-store', 'retry-after': RETRY_AFTER_S } },
        );
      },
    });
  let server: ReturnType<typeof serve>;
  try {
    server = input.tls === undefined ? serve() : servedWithTls(serve);
  } catch (error) {
    // The first bind of the port in a container, so this is where a taken one is met.
    if (!isAddressInUse(error) || (role !== 'web' && role !== 'sync')) throw error;
    throw new RolePortInUseError({ role, port: input.port });
  }
  const stopListening = markListening(server.url.origin);
  let stopped = false;
  return {
    stop(): void {
      if (stopped) return;
      stopped = true;
      server.stop(true);
      stopListening();
    },
  };
}
