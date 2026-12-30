// The `sync` role: which live queries this node serves, who is dialling it, and the socket it owns.
// Split from `role-start.ts` because it is the one role with an authenticator, a presence registry
// and a listener of its own — and because that file is the boot's index, not its detail.

import { ctxOf, logger, type RealtimeConfig, UltimateError } from '@ultimat3/core';
import {
  clientAddress,
  configuredHttp,
  defineHttpConfig,
  mergeHttpConfig,
  type WebSocketMount,
} from '@ultimat3/http';
import { listQueries } from '@ultimat3/query';
import type { SyncNode, SyncWs } from '@ultimat3/realtime/server';
import {
  ChannelHub,
  DEFAULT_MAX_TOPICS_PER_ACTOR,
  describeChannels,
  LiveQueryRegistry,
  listenSyncNode,
  liveQueryDefinition,
  PresenceRegistry,
  RingChangeBuffer,
  SocketRegistry,
  syncNode,
} from '@ultimat3/realtime/server';
import { syncPortFor } from './flag-number';
import { freeDevPortPair } from './port-pair-free';
import { portFree } from './port-probe';
import type { StartRolesOptions } from './role-start';
import { startOrWaitForBus } from './role-sync-bus-wait';
import type { Env } from './runtime-bindings';
import { quoteArg } from './shell-quote';
import { reauthFailureLimit, syncAuthenticator } from './sync-authenticator';
import { syncOriginsFrom } from './sync-url';
// A value edge back into `role-start.ts`, read only inside a call: the one parser of
// `TRUSTED_PROXY_HOPS`, never a second copy of it.
import { trustedHopsFromEnv } from './trusted-hops';
import { DEV_BINDING } from './web-binding';

/**
 * The neighbour was already listening. `X_PORT_IN_USE` is this package's own and is exactly what
 * `x doctor` reports for the same condition, so one taken port has one name wherever it is found.
 *
 * What shipped instead: `listenSyncNode`'s `Bun.serve` threw, `startSync` re-threw, and the
 * dispatcher rendered the caught value into `X_CLI_UNEXPECTED`'s cause —
 * `cause: Error: Failed to start server. Is port 4000 in use?`, `fix: x doctor --json`, from a
 * command that had just printed `web listening on 3999`. Three defects in one output: an
 * unstable code, a caught value rendered into a refusal, and a `fix:` that answered
 * "no findings — environment is shippable" when run (#F5).
 */
class SyncPortInUseError extends UltimateError {
  constructor(input: { port: number; webPort: number; suggested: number }) {
    super({
      code: 'X_PORT_IN_USE',
      cause: `the sync role binds PORT + 1, so \`x dev --port ${input.webPort}\` needs port ${input.port} and something is already listening on it`,
      // `freeDevPortPair`, never `neighbouringPort`: `x dev` binds a PAIR, so the neighbour of the
      // web port IS the sync port this refusal is about — the fix said `x dev --port 4000` for a
      // run that had just died on 4000, and a test named "its fix is a command that ends the
      // failure" pinned it.
      fix: `x dev --port ${quoteArg(String(input.suggested))}   # or free port ${input.port}: lsof -nP -iTCP:${input.port} -sTCP:LISTEN`,
      meta: { port: input.port, webPort: input.webPort },
    });
  }
}

/**
 * What a failed `listenSyncNode` really was, ASKED rather than read off the caught value: the
 * thrown thing is `Bun.serve`'s own English and interpolating it into a `cause:` is what
 * `scripts/catch-render.ts` refuses. `undefined` means "not a taken port" and the original value
 * is re-thrown untouched — a catch-all that renamed every listener failure would be worse than
 * the bare one it replaced.
 *
 * `probe` is injected so a test can be exactly "the port was taken" without racing a real socket.
 */
export async function syncBindRefusal(
  webPort: number,
  port: number,
  probe: (value: number) => Promise<boolean> = portFree,
): Promise<UltimateError | undefined> {
  if (await probe(port)) return undefined;
  return new SyncPortInUseError({
    port,
    webPort,
    suggested: await freeDevPortPair(webPort, probe),
  });
}

// Its rule lives in `flag-number.ts`, where the scrape port's reservation reads it too (`rolePorts`).
export { syncPortFor };

/**
 * A node that is built and subscribed but bound to nothing yet — the one moment the `web` role can
 * still mount its socket, since `web` binds its port first and a mount handed over after that is a
 * server already listening without it.
 */
export interface PreparedSync {
  readonly node: SyncNode;
  readonly registry: LiveQueryRegistry;
  /**
   * The socket as the WEB role can serve it, on the port that role already publishes.
   *
   * `x dev` does BOTH: this mount on `PORT`, and the node's own listener on `PORT + 1` below. They
   * are one node behind two doors, not two nodes — the sockets share the registry, the grants and
   * the change subscription — and which door a browser uses is whichever one it can reach.
   * `docker/` publishes the second; a laptop reached through one forwarded port uses the first.
   */
  readonly mount: WebSocketMount<SyncWs>;
  /**
   * Bind `PORT + 1`, and answer with the same object `startSync` always did. `appUrl` is the web
   * role's own origin when one runs here: named in the boot line beside the node's, and — under
   * `x dev` with an `APP_URL` declared — admitted as a page origin (`devOrigins`).
   */
  listen(appUrl: string | null): Promise<RunningSync>;
  /** Release the node when nothing ever bound it — a `web` role that threw after it was built. */
  stop(): Promise<void>;
}

/** What `startRoles` holds on to: where the node listens, and how to take it down. */
export interface RunningSync {
  readonly url: string;
  /** The node's registry, so the boot can hand it a change feed the database cannot produce. */
  readonly registry: LiveQueryRegistry;
  /** The node's channel hub — fed the same changes, so a declared channel's `records` flow in dev. */
  readonly hub: ChannelHub;
  stop(): Promise<void>;
}

/**
 * Every read the app declared `live: true` becomes a subscribable query on this node, through
 * `@ultimat3/realtime`'s own bridge. A registry with nothing in it answers every live `subscribe`
 * with "no live query registered", which is a working socket serving no reads — and it is what
 * kept the row gate that decides per subscriber from ever running outside a unit test.
 *
 * The context is the node's, and it carries no actor: it supplies the services and the clock the
 * shared read needs, never an authority. Who may subscribe, and which rows they see, is decided
 * per socket at subscribe time and again for every row of every delivery.
 *
 * **The per-TENANT subscription cap is deliberately unset, and both halves of it are.**
 * `assertCapacity` returns early unless `maxPerTenant` AND `tenantOf` are both given, so passing
 * one arms nothing — a knob that quietly does nothing is the defect this whole seam exists to
 * close. And no default is defensible: one tenant is a single person and the next is five
 * thousand seats, so any number here is either unreachable or an outage on a Monday morning. The
 * per-socket 128 stands because a socket is one browser tab, which is a bound the framework can
 * actually know, and so does the per-ACTOR 1,000 (`realtime.maxSubscriptionsPerActor`): one
 * principal's share is knowable where a tenant's is not. A deployment that wants the tenant cap
 * passes both:
 *
 *   new LiveQueryRegistry({ …, maxPerTenant: 5_000, tenantOf: (actor) => actor?.orgId ?? null })
 */
export function registerLiveQueries(options: StartRolesOptions): LiveQueryRegistry {
  // `?.` because a caller that builds only the registry (`role-sync-resume.test.ts`) hands no
  // runtime; unset is the registry's own `DEFAULT_MAX_PER_ACTOR`, which is what core leaves it.
  const maxPerActor = options.runtime?.realtime?.maxSubscriptionsPerActor;
  const registry = new LiveQueryRegistry({
    source: new RingChangeBuffer(),
    // One actor's — or one anonymous address's — share of this node's live queries, from the app's
    // `realtime.maxSubscriptionsPerActor`. Without it 79 sockets of one actor filled the node.
    ...(maxPerActor === undefined ? {} : { maxPerActor }),
    // A withheld row is a metric, never a frame and never an error: telling a client "there is a
    // row you may not see" is the leak the gate exists to prevent.
    onRowDenied: (event) => logger.debug('live.rows_denied', { ...event }),
  });
  const ctx = ctxOf({ role: 'sync', buildId: options.buildId });
  // The position a snapshot claims: the newest change this node had received when the read began.
  // The read then holds at least that change, so claiming it is true, and every later change is
  // above it. Unwired, every snapshot claimed `''` and a read that landed after any fan-out was
  // discarded as older than its own window (plan 101, slice 06 c).
  const lsn = (): string => registry.lastLsn;
  for (const target of listQueries()) {
    if (target.isLive) registry.register(liveQueryDefinition(target, { ctx, lsn }));
  }
  return registry;
}

/**
 * Whether a node in this process would read a committed change at all: a `live: true` query, or a
 * declared channel that lists `records`. What is left when neither exists is events channels, and
 * those ride the transport from whoever publishes them (`publishChannelEvent`) — so the boot asks
 * this before it holds a real database to having a replicator (`runtime-live-feed.ts`).
 */
export function syncReadsChanges(): boolean {
  return (
    listQueries().some((target) => target.isLive) ||
    describeChannels().some((declared) => declared.records.length > 0)
  );
}

/**
 * Who dialled the socket, resolved by `@ultimat3/http`'s `clientAddress()` — the rule the web role's
 * `ctx.ip` follows, at the same `TRUSTED_PROXY_HOPS`. It keys an anonymous live reader's rate
 * limit: read off the socket alone, a node behind an ingress put every anonymous viewer of the
 * fleet in the ingress's one bucket, and one visitor looping subscribes locked out the rest.
 *
 * The config is built only to carry the hops — `rateLimit.scope` is declared because
 * `defineHttpConfig` requires it, and this node runs no HTTP limiter that would read it.
 */
export function syncClientAddressOf(
  env: Env,
): (request: Request, socketAddress: string | null) => string | null {
  const hops = trustedHopsFromEnv(env);
  const config = defineHttpConfig(
    mergeHttpConfig(configuredHttp(), {
      rateLimit: { scope: 'process' },
      ...(hops === null ? {} : { trustProxy: true, trustedProxyHops: hops }),
    }),
  );
  return (request, socketAddress) =>
    clientAddress({
      headers: request.headers,
      config,
      socketAddress,
      urlProtocol: new URL(request.url).protocol,
    });
}

/**
 * The node's half of the app's per-actor caps: `realtime.maxSocketsPerActor`, the sockets one
 * principal may hold here. Absent, the node keeps its own default (16) — which is core's too.
 */
export function syncNodeCaps(realtime: RealtimeConfig | undefined): {
  readonly maxSocketsPerActor?: number;
} {
  const max = realtime?.maxSocketsPerActor;
  return max === undefined ? {} : { maxSocketsPerActor: max };
}

/** What one socket may join by `ChannelHub`'s own default (`maxTopicsPerSocket`). */
const TOPICS_PER_SOCKET = 64;

/**
 * The hub's half: an app that let one principal hold more sockets also lets it fill them, so its
 * topic cap grows along and is never what refuses it first.
 */
export function channelHubCaps(realtime: RealtimeConfig | undefined): {
  readonly maxTopicsPerActor?: number;
} {
  const max = realtime?.maxSocketsPerActor;
  if (max === undefined) return {};
  return { maxTopicsPerActor: Math.max(DEFAULT_MAX_TOPICS_PER_ACTOR, max * TOPICS_PER_SOCKET) };
}

const healthDetailPeersOf = (
  peers: readonly string[] | undefined,
): { readonly healthDetailPeers?: readonly string[] } =>
  peers === undefined ? {} : { healthDetailPeers: peers };

/**
 * What `x dev` adds to a DECLARED list: the origin its own web role is serving pages on, under
 * each loopback spelling a browser may have been pointed at. A declaration is the whole list, and
 * the scaffold's `.env` declares `APP_URL=http://localhost:3000` — so `x dev --port 4000`, or dev
 * opened as `127.0.0.1`, was a page on an origin nothing named and every socket was refused.
 *
 * Nothing is added to an EMPTY list: an undeclared node admits the origin it was reached on, which
 * already covers these and a forwarded host besides — and one entry would end that rule. Nothing
 * is added outside dev either: in a container the declaration is the operator's, and a wrong one
 * must refuse rather than be papered over by whatever address the process bound.
 */
function devOrigins(
  options: StartRolesOptions,
  declared: readonly string[],
  appUrl: string | null,
): string[] {
  if (!(options.http ?? DEV_BINDING).dev || appUrl === null || declared.length === 0) return [];
  const own = new URL(appUrl);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].map(
    (host) => `${own.protocol}//${host}:${own.port}`,
  );
  return [own.origin, ...loopback].filter((origin) => !declared.includes(origin));
}

/**
 * The node itself: its hub, its registry, its authenticator and its change subscription. Nothing
 * bound — `listen()` and the `web` role's mount are the two doors, and this is what is behind both.
 */
export async function prepareSync(options: StartRolesOptions): Promise<PreparedSync> {
  const sockets = new SocketRegistry();
  const hub = new ChannelHub({
    transport: options.runtime.transport,
    sockets,
    ...channelHubCaps(options.runtime.realtime),
  });
  // The node evaluated no credential of its own and no host ever handed it one, so every socket
  // the framework opened was anonymous and every guard, gate, presence entry and tenant cap
  // decided against `null`. The app's own HTTP resolver, or nothing at all — which is what `x dev`
  // with no authenticator should stay. ONE seam: the `runtime.syncAuthenticate` override beside it
  // was deleted in v31, so a socket and a request can never be answered by two identities.
  //
  // It re-authorizes: `syncAuthenticator` carries an `expiresAt` and a `refresh` of its own
  // (`MAX_CREDENTIAL_TTL_MS`), re-asking the app's resolver with the upgrade's own
  // `cookie`/`authorization`, so `logout` closes the socket and not only the HTTP session.
  const authenticate = syncAuthenticator(options.buildId);
  const registry = registerLiveQueries(options);
  const origins = syncOriginsFrom(options.env);
  const node = syncNode({
    hub,
    registry,
    transport: options.runtime.transport,
    buildId: options.buildId,
    sockets,
    ...(authenticate === undefined ? {} : { authenticate }),
    ...reauthFailureLimit(),
    // `APP_URL`'s origin, and when one is declared it is the WHOLE list: the origin this node was
    // reached on is no longer admitted beside it. Undeclared, that origin (and its https spelling
    // when TLS ended at a proxy) is what is admitted; anything else is refused before
    // `authenticate` (X_SOCKET_ORIGIN_REFUSED). Held by reference: `listen` adds `x dev`'s own.
    allowedOrigins: origins,
    // Dev may keep the reached-on origin beside a declaration and a container may not: `x dev`
    // binds loopback, so a `Host` reaches it only through a forward its own user set up.
    ...((options.http ?? DEV_BINDING).dev ? { admitReachedOrigin: true } : {}),
    // Who this node's OWN `/healthz` and `/readyz` tell the detail to: the app's one declaration,
    // the same list the web role reads. Unset, the node keeps its default (the box itself).
    ...healthDetailPeersOf(configuredHttp()?.healthDetailPeers),
    clientAddressOf: syncClientAddressOf(options.env),
    ...syncNodeCaps(options.runtime.realtime),
    // Tier 1 is presence, and without a registry the node answers a topic subscribe with no member
    // list at all — the KV bucket the transport just created would hold nothing and every `sync`
    // container would run a presence-less protocol. It reads and writes `transport.shared`, so it
    // is exactly as multi-node as the transport behind it: in-process here, the bucket under NATS.
    presence: new PresenceRegistry({
      transport: options.runtime.transport,
      hub,
      ttlMs: options.runtime.presenceTtlMs,
    }),
  });
  const stopWaiting = await startOrWaitForBus(node, options.runtime);
  return {
    node,
    registry,
    // The node's OWN path, asked rather than restated: `SyncNodeOptions.path` is settable and a
    // second copy of `/_x/sync` here is the copy that stays behind when it moves.
    mount: { path: node.path, fetch: node.fetch, websocket: node.websocket },
    stop: async () => {
      stopWaiting();
      await node.stop();
    },
    listen: async (appUrl) => {
      origins.push(...devOrigins(options, origins, appUrl));
      return await listen(options, node, { registry, hub }, appUrl, stopWaiting);
    },
  };
}

/**
 * The node's own socket, on `PORT + 1`. The sync role owns it because websockets and the request
 * pipeline drain differently, and `docker/` publishes it as a service of its own.
 *
 * Kept a step of its own so `web` binds BEFORE it: the two refusals below are about a taken
 * neighbouring port, and reversing the order would answer a second `x dev` on this checkout with
 * "port 3001 is in use" when the fact worth printing is that 3000 is.
 *
 * Port 0 IS passed through to the kernel, web role or not. A scratch server (`x shot`, `ui.shot`,
 * a test) asks for 0, and its pages dial `/_x/sync` on their OWN origin — the web role's mount
 * (`sync-url.ts`) — so nothing computes this listener's port from the web port's. Deriving
 * `PORT + 1` from the kernel's answer asked for one specific port nobody had checked, and under
 * load another socket held it: the boot died `X_PORT_IN_USE` (role-realtime.test.ts, 6 of 20 with
 * 12,000 loopback connections held). The reported url is the listener's own bound address.
 */
async function listen(
  options: StartRolesOptions,
  node: SyncNode,
  feeds: Pick<RunningSync, 'registry' | 'hub'>,
  appUrl: string | null,
  /** `startOrWaitForBus`'s cancel: a node stopped while it waits must not start on a reconnect. */
  stopWaiting: () => void,
): Promise<RunningSync> {
  const port = syncPortFor(options.port);
  try {
    // The SAME interface the web role binds, resolved from the same option and the same default.
    // Without this the sync node took Bun's `0.0.0.0` while `x dev`'s web role took `localhost`,
    // so the one socket that streams live database patches was the one socket on every
    // interface — and `WebBinding`'s own docstring is about not serving a laptop's app to a café.
    const binding = options.http ?? DEV_BINDING;
    // No drain grace UNDER `x dev`: there is one node and it is the one going away, and a grace
    // there was five seconds of every Ctrl-C (measured 2026-09-06, 5.0s of 5.1s) spent on a
    // reconnect frame whose target does not exist yet. A container is the opposite case — other
    // sync pods are up — and a grace of 0 there dropped every socket at once on SIGTERM, so it
    // takes the node's own default and spreads the reconnects.
    const listener = listenSyncNode(node, {
      port,
      hostname: binding.hostname,
      ...(binding.dev ? { drainGraceMs: 0 } : {}),
    });
    // BOTH doors, named, once. `sync node ready` said only that a node existed: the first question
    // a failing browser socket raises — "is the ws server up, and where?" — had no answer anywhere
    // in the boot output, and the port was never printed at all. It is also what an editor's port
    // forwarding reads: a url in the terminal is how VS Code and a Codespace learn a port exists.
    logger.info('sync reachable', {
      node: `${listener.url}${node.path}`,
      app: appUrl === null ? null : `${appUrl}${node.path}`,
    });
    return {
      url: listener.url,
      ...feeds,
      stop: async () => {
        // First, as `prepareSync`'s own stop does: the bus's reconnect subscription otherwise
        // outlived the node and called `node.start()` on it after this stop returned.
        stopWaiting();
        listener.stop();
        await node.stop();
      },
    };
  } catch (error) {
    stopWaiting();
    await node.stop();
    const refusal = await syncBindRefusal(options.port, port);
    if (refusal !== undefined) throw refusal;
    throw error;
  }
}

/** Both steps, for a caller with no web role to mount anything on. */
export async function startSync(options: StartRolesOptions): Promise<RunningSync> {
  const prepared = await prepareSync(options);
  return await prepared.listen(null);
}
