// An isolated HTTP/sync host and compiled island. Only the outgoing WebSocket add is gated:
// role reads, position capture, channel authorization, hydration and router swaps are real.
import { expect } from 'bun:test';
// why: Bun has no file-URL-to-path API; the navigation entry lives beside the CLI package.
import { fileURLToPath } from 'node:url';
import type { Route } from '@ultimat3/http';
import { cspHashSource, defineHttpConfig, httpServer } from '@ultimat3/http';
import { allow } from '@ultimat3/policy';
import { channel, channelRef } from '@ultimat3/realtime';
import type { TransportHandler } from '@ultimat3/realtime/adapter';
import { installChannelTransport } from '@ultimat3/realtime/adapter';
import {
  ChannelHub,
  captureChannelPosition,
  InProcessTransport,
  LiveQueryRegistry,
  PresenceRegistry,
  publishChannelEvent,
  RingChangeBuffer,
  SocketRegistry,
  syncNode,
} from '@ultimat3/realtime/server';
import type { IslandDirective } from '@ultimat3/render';
import {
  clientNavigationTags,
  emitIslandAttributes,
  emitIslandProps,
  HYDRATE_RUNTIME_BODIES,
  hydrateRuntime,
  renderHead,
} from '@ultimat3/render';
import { buildIslands } from '../src/island-bundle';
import { fixtureAppRoot } from '../src/templates/island-fixture';
import { buildNavigationScript } from '../src/worker-bundle';

const FILE = 'apps/web/site/channel-role.island.tsx';
const NAME = 'e2e-team-page-position';
const PARAMS = { teamId: 'team1' };
const BUILD = 'channel-position-e2e';
const declared = channel(channelRef(NAME, { params: ['teamId'] }), {
  events: true,
  policy: allow('public'),
});

const ISLAND = `import { channelRef, useChannel } from '@ultimat3/realtime';
import { scheduleRefresh } from '@ultimat3/render/client';
const team = channelRef('${NAME}', { params: ['teamId'] });
export function mount(el, props) {
  const state = window.__joinGap;
  state.mounts += 1;
  el.querySelector('#role').textContent = props.role;
  state.refresh = scheduleRefresh;
  const seat = useChannel(team, { teamId: props.teamId }, {
    position: props.position,
    onGap: () => { state.gaps += 1; scheduleRefresh(); },
    onEvent: () => { state.events += 1; scheduleRefresh(); },
    onPresence: (event) => { if (event.presence === 'sync') state.rosters += 1; },
  });
  return () => { state.disposals += 1; seat.release(); };
}
`;

// Installed before the first island import. Captures bytes supplied to the real WebSocket,
// rather than manufacturing a subscribe frame or replacing any protocol implementation.
const PROBE = `window.__joinGap = {
  hold: false, held: null, mounts: 0, disposals: 0, gaps: 0, events: 0, rosters: 0,
  sent: [], intervals: [], errors: [],
};
addEventListener('error', e => window.__joinGap.errors.push(String(e.message)));
addEventListener('unhandledrejection', e => window.__joinGap.errors.push(String(e.reason)));
const send = WebSocket.prototype.send;
WebSocket.prototype.send = function(data) {
  const frame = JSON.parse(String(data));
  const state = window.__joinGap;
  if (frame.type === 'subscribe' && frame.target.kind === 'channel') {
    if (frame.op === 'add' && state.hold) {
      state.hold = false;
      state.held = { socket: this, data, frame };
      return;
    }
    state.sent.push(frame);
  }
  return send.call(this, data);
};
window.__joinGap.release = () => {
  const state = window.__joinGap;
  const held = state.held;
  state.held = null;
  state.sent.push(held.frame);
  send.call(held.socket, held.data);
};
const interval = window.setInterval;
window.setInterval = function(fn, ms, ...args) {
  window.__joinGap.intervals.push(ms);
  return interval.call(window, fn, ms, ...args);
};`;

export async function channelJoinGapFixture() {
  const app = await fixtureAppRoot('channel-join-gap', [{ path: FILE, contents: ISLAND }]);
  let detached: (() => void) | undefined;
  const transport = new (class extends InProcessTransport {
    override async subscribe(subject: string, handler: TransportHandler) {
      const subscription = await super.subscribe(subject, handler);
      return {
        subject: subscription.subject,
        unsubscribe: () => {
          subscription.unsubscribe();
          detached?.();
        },
      };
    }
  })();
  const uninstall = installChannelTransport(transport);
  const sockets = new SocketRegistry();
  const hub = new ChannelHub({ transport, sockets });
  const node = syncNode({
    hub,
    transport,
    sockets,
    buildId: BUILD,
    registry: new LiveQueryRegistry({ source: new RingChangeBuffer() }),
    presence: new PresenceRegistry({ transport, hub }),
  });
  let role = 'member';
  let reads = 0;
  let published = 0;
  const otherReads: string[] = [];
  let readGate:
    | {
        captured: ReturnType<typeof Promise.withResolvers<void>>;
        resume: ReturnType<typeof Promise.withResolvers<void>>;
      }
    | undefined;
  try {
    const bundle = await buildIslands(app.path, { only: FILE });
    const chunk = bundle.chunks[0] ?? expect.unreachable('the role island did not build');
    const entry = fileURLToPath(new URL('../../render/src/navigation-entry.ts', import.meta.url));
    const navigation = await buildNavigationScript(process.cwd(), { entry });
    if (navigation === undefined) expect.unreachable('the client router did not build');
    const navigationHead = renderHead(
      clientNavigationTags({
        surface: 'web:app',
        buildId: BUILD,
        scriptUrl: navigation.url,
      }),
    );
    const documentFor = async (team: boolean): Promise<string> => {
      // The position must precede the state read, including on refresh.
      const position = team ? await captureChannelPosition(declared, PARAMS) : undefined;
      const gate = team ? readGate : undefined;
      if (gate !== undefined) {
        readGate = undefined;
        gate.captured.resolve();
        await gate.resume.promise;
      }
      const currentRole = role;
      if (team) reads += 1;
      const directive: IslandDirective = {
        islandId: 'channel-role',
        strategy: 'idle',
        entry: chunk.url,
        props: { teamId: PARAMS.teamId, role: currentRole, position: position ?? '' },
      };
      return (
        '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
        '<title>Team</title><meta name="ultimate-sync" content="/_x/sync">' +
        `<meta name="ultimate-build" content="${BUILD}">${navigationHead}` +
        '<script src="/probe.js"></script></head><body><main>' +
        '<a id="team-link" href="/team">Team</a>' +
        (team
          ? `<div ${emitIslandAttributes(directive)}>${emitIslandProps(directive)}` +
            `<span id="role">${currentRole}</span></div>`
          : '<h1>Start</h1>') +
        '</main>' +
        (team ? hydrateRuntime([directive]) : '') +
        '</body></html>'
      );
    };
    const routes: Route[] = ['/start', '/team'].map((path) => ({
      method: 'GET',
      path,
      meta: { name: path, auth: 'public', navigation: { surface: 'web:app', prefetch: false } },
      handler: async () =>
        new Response(await documentFor(path === '/team'), {
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
    }));
    const pipeline = httpServer({
      routes,
      role: 'web',
      config: defineHttpConfig({
        dev: false,
        buildId: BUILD,
        rateLimit: { enabled: false },
        security: {
          csp: {
            extend: { 'script-src': HYDRATE_RUNTIME_BODIES.map(cspHashSource) },
            reportUri: null,
            reportOnly: false,
          },
        },
      }),
    });
    await node.start();
    const server = Bun.serve({
      port: 0,
      websocket: node.websocket,
      fetch: async (request, host) => {
        const path = new URL(request.url).pathname;
        if (path === '/favicon.ico') return new Response(null, { status: 204 });
        if (path === node.path) return node.fetch(request, host);
        const asset = bundle.assetAt(path);
        const code =
          path === '/probe.js' ? PROBE : path === navigation.url ? navigation.code : asset?.code;
        if (code !== undefined)
          return new Response(code, { headers: { 'content-type': 'text/javascript' } });
        if (path !== '/team' && path !== '/start' && path !== '/favicon.ico') otherReads.push(path);
        return pipeline.fetch(request);
      },
    });
    return {
      base: `http://localhost:${String(server.port)}`,
      reads: () => reads,
      published: () => published,
      otherReads: () => [...otherReads],
      holdRead: () => {
        const gate = {
          captured: Promise.withResolvers<void>(),
          resume: Promise.withResolvers<void>(),
        };
        readGate = gate;
        return { captured: gate.captured.promise, resume: () => gate.resume.resolve() };
      },
      subscribers: () => hub.subscriberCount(declared.topic(PARAMS)),
      waitForDrop: () =>
        new Promise<void>((resolve) => {
          if (hub.subscriberCount(declared.topic(PARAMS)) === 0) return resolve();
          detached = () => {
            if (hub.subscriberCount(declared.topic(PARAMS)) === 0) {
              detached = undefined;
              resolve();
            }
          };
        }),
      reset: () => {
        role = 'member';
        reads = 0;
        published = 0;
        otherReads.length = 0;
      },
      changeRole: async (next: string) => {
        role = next;
        await publishChannelEvent(declared, PARAMS, { changed: 'role' });
        published += 1;
      },
      close: async () => {
        try {
          server.stop(true);
          await node.stop();
        } finally {
          uninstall();
          app[Symbol.dispose]();
        }
      },
    };
  } catch (error) {
    await node.stop();
    uninstall();
    app[Symbol.dispose]();
    throw error;
  }
}
