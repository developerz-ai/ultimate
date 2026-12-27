// An open tab shows a save by itself: the server half. One event stream under `/_x` says which
// generation this process serves, and the script beside it (`dev-refresh-script.ts`) refreshes a page
// rendered from another one. `x dev` alone passes it to `startDev`; `serve.ts` and `x build` have no
// field to name it in, so nothing of it reaches a build.

import { isDraining, onShutdown } from '@ultimat3/core';
import type { RequestContext, Route, UltimateRequest } from '@ultimat3/http';
import { applyCacheHeaders, NO_STORE, stream } from '@ultimat3/http';
import { assetRouteMeta } from './asset-route-meta';
import { answeredHere, assertSameOrigin, hostRefusal } from './dev-dashboard-guard';
import {
  REFRESH_BEAT_MS,
  REFRESH_EVENTS_PATH,
  REFRESH_SCRIPT_PATH,
  refreshScript,
  refreshTag,
} from './dev-refresh-script';
import { msg } from './messages';
import { revalidatedResponse } from './revalidated-response';

/**
 * Streams held at once, whoever asks. HTTP/1.1 gives a browser six connections per host, shared by
 * every tab: one stream for each of six tabs left none for the page a seventh request needs.
 */
export const REFRESH_STREAMS = 3;

/**
 * What the gate's e2e run hands the app it drives: `E2E_ROOT_ENV` of `@ultimat3/testing`, pinned to it
 * by `dev-refresh.test.ts`. Spelled here because the import would load the test harness into `x dev`.
 */
export const E2E_RUN_ENV = 'ULTIMATE_E2E_ROOT';

/** A test is on no page, so a save to one costs an open tab nothing. */
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

/** What a landed generation meant for the open tabs. `tabs` counts the streams it was sent to. */
export interface RefreshOutcome {
  readonly tabs: number;
  /** The codes that keep the build red, each once. Empty: the tabs were told to refresh. */
  readonly waitsFor: readonly string[];
}

/** What the terminal's reload line ends with: nothing when no tab is open. */
export function refreshOutcomeText({ tabs, waitsFor }: RefreshOutcome): string {
  if (tabs === 0) return '';
  if (waitsFor.length === 0) return msg('cli.dev.refresh.told', { tabs });
  return msg('cli.dev.refresh.waits', { tabs, codes: waitsFor.join(', ') });
}

export interface DevRefresh {
  /**
   * The tag for a document rendered now. Read per render: it names the generation. Nothing for a
   * `ctx` whose caller the two routes below refuse, as a phone on `x dev --host`.
   */
  readonly tag: (ctx?: RequestContext) => string;
  /** `route`, whose document loses the tag on its way to such a caller. */
  page(route: Route): Route;
  readonly routes: readonly Route[];
  /**
   * A file the watcher saw change, before its events are gathered into one rebuild. From here until
   * the build that has it lands no tab is ready, whichever way that goes: a build that fails or a
   * restart lands nothing.
   */
  touch(file: string): void;
  /**
   * A build starts: what was touched until now is its. What is touched while it runs is the next
   * one's, since it may have been read before that save.
   */
  take(): void;
  /**
   * A generation this process now serves, built for `file`. `waitsFor` is what keeps it red: such a
   * one is not shown.
   */
  land(file: string, waitsFor: readonly string[]): RefreshOutcome;
  /**
   * The build came to nothing, and `waitsFor` is why. The generation served stays, red until the next
   * one lands, which has this one's files too.
   */
  fail(waitsFor: readonly string[]): void;
  /** Ends every stream and refuses new ones. */
  close(): void;
}

/**
 * Whether this `x dev` refreshes tabs. Not where it stands in for a deploy (`BUILD_ID`, the one build
 * it serves whatever is saved), nor in the gate's e2e run: there the tab is the test's, and a save
 * from the developer or from another agent would reload it in the middle of a step.
 */
export const refreshesTabs = (env: Readonly<Record<string, string | undefined>>): boolean =>
  (env['BUILD_ID'] ?? '') === '' && (env[E2E_RUN_ENV] ?? '') === '';

/** Takes the tag out of a document on its way out, a streamed one as it goes. */
const untagged = (document: Response): Response =>
  new HTMLRewriter()
    .on(`script[src="${REFRESH_SCRIPT_PATH}"]`, {
      element(tag) {
        tag.remove();
      },
    })
    .transform(document);

interface Tab {
  readonly to: ReadableStreamDefaultController<Uint8Array>;
  /** What it is told once it has read the last thing: the newest verdict, or that its place is gone. */
  owed: 'page' | 'rest' | undefined;
}

const encoder = new TextEncoder();
const frame = (event: string, data: string): Uint8Array =>
  encoder.encode(`event: ${event}\ndata: ${data}\n\n`);

export function devRefresh(input: {
  readonly devUrl: () => string;
  /** The codes that keep the boot's own generation red. */
  readonly waitsFor: readonly string[];
}): DevRefresh {
  // The process as well as its generation: a restart is a new page whatever its count says.
  const boot = crypto.randomUUID().slice(0, 8);
  let count = 0;
  let waitsFor = input.waitsFor;
  let closed = false;
  const touched = new Set<string>();
  /** What the build under way has over the generation served, a failed one before it included. */
  const building = new Set<string>();
  const tabs = new Set<Tab>();
  /** Those that lost their place and have not read so yet. */
  const leaving = new Set<Tab>();

  /** A generation the tabs were not told to refresh for, since more had been saved when it landed. */
  let untold = false;

  const generation = (): string => `${boot}.${String(count)}`;
  const ready = (): boolean => waitsFor.length === 0 && touched.size === 0 && building.size === 0;
  const page = (): Uint8Array =>
    frame('page', JSON.stringify({ generation: generation(), ready: ready() }));
  /** Room for one: a tab that has not read the last thing it was sent would queue the rest for good. */
  const reads = ({ to }: Tab): boolean => (to.desiredSize ?? 0) > 0;
  const hand = (tab: Tab): void => {
    const { owed } = tab;
    if (owed === undefined) return;
    // Before it is given: a tab that waits for it has it at once, and asks for more from in here.
    tab.owed = undefined;
    tab.to.enqueue(owed === 'page' ? page() : frame('rest', ''));
  };
  const owe = (tab: Tab, what: 'page' | 'rest'): void => {
    tab.owed = what;
    if (reads(tab)) hand(tab);
  };
  const tell = (): void => {
    for (const tab of tabs) owe(tab, 'page');
  };
  const beat = setInterval(() => {
    for (const tab of tabs) if (reads(tab)) tab.to.enqueue(frame('beat', ''));
  }, REFRESH_BEAT_MS);
  beat.unref();

  const close = (): void => {
    closed = true;
    clearInterval(beat);
    for (const tab of [...tabs, ...leaving]) {
      hand(tab);
      tab.to.close();
    }
    tabs.clear();
    leaving.clear();
  };
  // At the drain's first phase: a stream never ends by itself, and a restart waited for each one
  // until the drain's deadline cut it.
  const unregister = onShutdown('dev-refresh', close, { phase: 'accept' });

  /** Ends the stream of a tab that was told its place is gone. */
  const left = (tab: Tab): void => {
    if (tab.owed === undefined && leaving.delete(tab)) tab.to.close();
  };

  /** The newest three keep their place: the tab opened or shown last is the one being looked at. */
  const admit = (tab: Tab): void => {
    for (const oldest of tabs) {
      if (tabs.size < REFRESH_STREAMS) break;
      tabs.delete(oldest);
      leaving.add(oldest);
      owe(oldest, 'rest');
      left(oldest);
    }
    tabs.add(tab);
    owe(tab, 'page');
  };

  const events = (request: UltimateRequest): Response => {
    const refused = hostRefusal(request, input.devUrl());
    if (refused !== undefined) return refused;
    assertSameOrigin(request);
    if (closed || isDraining()) return new Response(null, { status: 204 });
    let held: Tab | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(to) {
        held = { to, owed: undefined };
        admit(held);
      },
      // It has read: the verdicts it missed are one now.
      pull() {
        if (held === undefined) return;
        hand(held);
        left(held);
      },
      cancel() {
        if (held === undefined) return;
        tabs.delete(held);
        leaving.delete(held);
      },
    });
    return applyCacheHeaders(stream(body, { contentType: 'text/event-stream' }), NO_STORE);
  };

  return {
    tag: (ctx) => (ctx === undefined || answeredHere(ctx) ? refreshTag(generation()) : ''),
    // Out of the answer and not left out of the render: a `static` or `isr` document is rendered for
    // nobody in particular, and the store hands one to this machine and to a phone alike.
    page: (route) => ({
      method: route.method,
      path: route.path,
      // Read per request, as the route's own getter is: a save may move the page's policy.
      get meta() {
        return route.meta;
      },
      handler: async (request, ctx) => {
        const answer = await route.handler(request, ctx);
        const markup = answer.headers.get('content-type')?.startsWith('text/html') === true;
        return !markup || answer.body === null || answeredHere(ctx) ? answer : untagged(answer);
      },
    }),
    routes: [
      {
        method: 'GET',
        path: REFRESH_SCRIPT_PATH,
        meta: assetRouteMeta({ name: 'dev._x.refresh.script', auth: 'public' }),
        handler: (request) =>
          hostRefusal(request, input.devUrl()) ??
          revalidatedResponse(request, refreshScript(), 'text/javascript; charset=utf-8'),
      },
      {
        method: 'GET',
        path: REFRESH_EVENTS_PATH,
        meta: assetRouteMeta({ name: 'dev._x.refresh', auth: 'public' }),
        handler: events,
      },
    ],
    touch: (file) => {
      const was = ready();
      touched.add(file);
      if (was) tell();
    },
    take() {
      for (const file of touched) building.add(file);
      touched.clear();
    },
    land(file, next) {
      // `file` too: a second event for one write builds again, and the build before it has already
      // taken what was touched. A migration applied beside this process has only its own name here.
      const onlyTests = [...building, file].every((path) => TEST_FILE.test(path));
      building.clear();
      const turned = (waitsFor.length === 0) !== (next.length === 0);
      waitsFor = [...new Set(next)];
      if (!onlyTests || turned) {
        count += 1;
        untold = true;
      }
      tell();
      const told = untold && touched.size === 0;
      if (told) untold = false;
      return { tabs: told ? tabs.size : 0, waitsFor };
    },
    fail(why) {
      waitsFor = [...new Set(why)];
      tell();
    },
    close() {
      unregister();
      close();
    },
  };
}
