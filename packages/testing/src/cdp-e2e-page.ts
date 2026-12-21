// One responsibility: one TAB over a raw CDP session — navigate, reload, evaluate, click, wait. The
// session (`cdp-e2e-session.ts`) attaches it and owns everything browser-wide: the network
// condition, the init scripts, the socket and request log. Launching is `cdp-launch.ts` and the
// wire is `cdp-connection.ts`.
//
// A handful of methods — and a real finger (`touchDrag`) and key (`press`) — which is why this sits
// next to `@ultimat3/scraping` rather than going through it: `ScrapePage` is a full scraping surface whose intended implementation is
// `puppeteer-core`, and an e2e driver needs none of it.

import type { CdpConnection } from '@ultimat3/scraping/cdp';
import { CdpCallFailedError, CdpTimeoutError } from '@ultimat3/scraping/cdp';
import type { AxTreeNode } from './ax-node';
import { axRecord, toAxTreeNodes } from './ax-node';
import { captureConsole } from './cdp-console-capture';
import { tabEmulation } from './cdp-e2e-emulation';
import { keyEvents } from './cdp-key-press';
import { pointerClickOn } from './cdp-pointer-click';
import { registerTabPort } from './cdp-ports';
import type { AxTreeRequest, E2eBrowserPage, TabViewport } from './e2e-page';

/**
 * A page selector becomes a JavaScript string literal in the click expression. JSON's escapes
 * leave `<` and the two line separators raw; escape all three in the generated source text, while
 * decoding on the page still hands `querySelector` the selector unchanged.
 */
const literalOf = (selector: string): string =>
  JSON.stringify(selector)
    .replaceAll('<', '\\u003c')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');

/** What the page threw, when `Runtime.evaluate` answered with an exception rather than a value. */
const thrownIn = (result: Record<string, unknown> | undefined): string | undefined => {
  const thrown = result?.['exceptionDetails'];
  if (typeof thrown !== 'object' || thrown === null) return undefined;
  const text = (thrown as Record<string, unknown>)['text'];
  return typeof text === 'string' ? text : 'the expression threw in the page';
};

/** `Runtime.evaluate`'s answer, unwrapped. Every field here is somebody else's JSON. */
const evaluated = (result: Record<string, unknown> | undefined): unknown => {
  const threw = thrownIn(result);
  if (threw !== undefined) {
    throw new CdpCallFailedError({ method: 'Runtime.evaluate', detail: threw });
  }
  const remote = result?.['result'];
  if (typeof remote !== 'object' || remote === null) return undefined;
  return (remote as Record<string, unknown>)['value'];
};

/**
 * What Chrome answers a `Runtime.evaluate` that was in flight when the document committed (#774):
 * the call is refused at the protocol level, not thrown in the page. The same first text is also
 * what a CLOSED tab answers, which is why `waitFor` asks for the target before it polls again.
 */
const NAVIGATED_AWAY = [
  'Inspected target navigated or closed',
  'Execution context was destroyed',
  'Cannot find context with specified id',
  // A tree node's DOM id from the document that was just replaced (`DOM.resolveNode`).
  'No node with given id found',
] as const;

/** A call refused because the document it addressed is gone: "not this document", not a failure. */
export const navigatedAway = (error: unknown): error is CdpCallFailedError =>
  error instanceof CdpCallFailedError && NAVIGATED_AWAY.some((text) => error.cause.includes(text));

/** One tab: the port the driver drives, plus what a multi-tab acceptance suite asks of one. */
export interface E2eTab extends E2eBrowserPage {
  readonly targetId: string;
  /** Browser-wide, like the switch it models: every tab AND every worker goes with it. */
  offline(enabled: boolean): Promise<void>;
  /**
   * THIS tab's scripting, off or back on (`Emulation.setScriptExecutionDisabled`): the page's own
   * scripts stop. What proves a page works with no JS — a link that only a script could follow is
   * a page that fails for every visitor whose JS did not load. Takes effect from the next document.
   * Off, `evaluate` still answers a SYNCHRONOUS expression and `click` still clicks, but no page
   * callback runs — so `goto`, which waits on the page's `load` listener, never settles: navigate
   * with `evaluate('location.href = …')` and poll with `waitFor`.
   */
  scripting(enabled: boolean): Promise<void>;
  /**
   * A REAL click: a pointer moved onto the element, pressed and released through
   * `Input.dispatchMouseEvent`, so the browser hit-tests the press as it would a person's.
   * `click()` dispatches straight at the element and can never see what is over it. Two things
   * decide where the press lands, and they are different: first the ACTIONABILITY CHECK, which
   * scrolls the element to the middle and waits, up to the load timeout, until its rect is the same
   * on two consecutive frames and `elementFromPoint` at a point of it is the element or inside it,
   * and presses the first point it samples that hits it (its middle when that does, else a quarter
   * of it); then the browser's own hit test at that point. When every sampled point is covered (an
   * overlay, a view transition, a modal) the check refuses with `X_CDP_TIMEOUT` naming what covers
   * it, and nothing is pressed.
   *
   * Handled: a target that starts hidden, is replaced by a render, is pushed out of the window
   * again and again, wraps over lines, is taller than the window, sits in a scroll pane that clips
   * it, or is only partly hit-testable (a clip-path, a transform's empty corner): the points of its
   * visible part are tried in turn, and the pointer's own move is judged again before the press.
   * Not supported, and refused by name rather than guessed at: a target inside an iframe or a shadow
   * root (a selector searches the top document, and the refusal says the page has one), and one that
   * never stops moving (an animation: the refusal says it kept moving, and to wait for it or turn it
   * off in the test).
   */
  pointerClick(selector: string): Promise<void>;
  /**
   * A REAL finger (`Input.dispatchTouchEvent`, touch emulation on for the tab the first time): a
   * start at `from`, `steps` moves to `to`, an end, in viewport CSS px. Trusted input, so the
   * browser hit-tests it, honours `touch-action`, and may take it for a scroll and send
   * `pointercancel` — what a page-dispatched touch PointerEvent can never show (no active pointer).
   */
  touchDrag(from: TouchPoint, to: TouchPoint, steps?: number): Promise<void>;
  /**
   * A REAL key press (`Input.dispatchKeyEvent`, down then up) at whatever has focus, so its default
   * action runs: Tab moves focus, which a dispatched `KeyboardEvent` never does. A name in
   * `PRESS_KEYS` or one printable ASCII character but `+`, optionally after modifiers held for it:
   * `Shift+Tab`, `Control+k`, `Meta+Shift+Enter` (`Alt`, `Control`, `Meta`, `Shift`). Shift makes
   * the key a US keyboard would (`Shift+a` is `A`, `Shift+1` is `!`, `Shift+/` is `?`), and a
   * shifted character presses its key with Shift held (`?` is `Shift+/`).
   */
  press(key: string): Promise<void>;
  /** Required on a tab: the audit of every `e2eTest` reads it (`e2e-a11y-run.ts`). */
  accessibilityTree(request: AxTreeRequest): Promise<readonly AxTreeNode[]>;
  /** Reload the page at its own address, hash included (`Page.reload`), and wait for the load. */
  reload(): Promise<void>;
  /** Poll `expression` in the page until it is truthy, or refuse naming `what`. */
  waitFor(expression: string, what: string, timeoutMs?: number): Promise<void>;
  /** The IndexedDB databases this tab's origin holds, by name, sorted. */
  indexedDbNames(): Promise<readonly string[]>;
  /**
   * Undo every `viewport`, `scripting(false)` and touch override this tab was given, sending nothing
   * when there is none: the e2e run calls it before each test from a file's SECOND on — the first
   * keeps what its `beforeAll` set up — so a file's tests share its tab and never each other's
   * emulation. Optional: a hand-rolled tab need not have it.
   */
  restoreEmulation?(): Promise<void>;
  close(): Promise<void>;
}

/** Each dimension a whole number of px a window can have; zoom one a browser offers. */
const VIEWPORT_MAX_PX = 10_000;
const ZOOM_RANGE = [0.25, 5] as const;

/** A viewport point in CSS px, as `getBoundingClientRect()` answers it. */
export interface TouchPoint {
  readonly x: number;
  readonly y: number;
}

export { PRESS_KEYS } from './cdp-key-press';

export interface CdpE2eTabOptions {
  readonly connection: CdpConnection;
  /** The attached tab's flattened session — every page call carries it. */
  readonly sessionId: string;
  readonly targetId: string;
  /**
   * How long a navigation's load event may take. Distinct from the connection's per-call deadline:
   * `Page.navigate` ANSWERS as soon as the navigation is committed, so the wait for the load event
   * is a second budget and is the one an app makes long.
   */
  readonly loadTimeoutMs: number;
  /** The session's browser-wide switch, which `offline()` forwards to. */
  readonly offline: (enabled: boolean) => Promise<void>;
  /**
   * The raw-tab accessibility audit (`e2e-a11y-tabs.ts`), which the session wires: `navigated`
   * after every settled `goto`/`reload`, `used` on every call the tab sends, `closed` once
   * `close()` is answered. Absent, a tab is a
   * bare driver — what this file's own unit tests build.
   */
  readonly audit?: { navigated(): Promise<void>; used(): void; closed(): void } | undefined;
}

const POLL_MS = 100;

/** The one place the framework reads a whole document's accessibility tree. */
export const FULL_AX_TREE = 'Accessibility.getFullAXTree';

/**
 * Run ON the resolved node: a document answers for its `<html>`, opening tag only — its whole
 * markup starts with the head, which names nothing. Bounded as `e2e-a11y.ts` says.
 */
const DESCRIBE_NODE = `function (selectors) {
  const el = this.nodeType === 9 ? this.documentElement : this;
  if (!el || typeof el.outerHTML !== 'string') return JSON.stringify({ html: '', matches: [] });
  const html = el === document.documentElement ? el.outerHTML.slice(0, el.outerHTML.indexOf('>') + 1) : el.outerHTML;
  return JSON.stringify({
    html: html.slice(0, 120),
    matches: selectors.filter((s) => { try { return el.matches(s); } catch { return false; } }),
  });
}`;

/** A tab over a session the caller has already attached and enabled (`cdp-e2e-session.ts`). */
export function cdpE2eTab(options: CdpE2eTabOptions): E2eTab {
  const sendRaw = options.connection.send.bind(options.connection);
  const send: CdpConnection['send'] = (...args) => {
    options.audit?.used();
    return sendRaw(...args);
  };
  const { sessionId } = options;

  // `url()` is SYNCHRONOUS on the port, and CDP has no synchronous read — so the last committed
  // url is tracked here. Seeded with the tab's own starting url rather than '' so a `reload()`
  // before any `goto()` navigates somewhere real.
  let current = 'about:blank';
  // What this tab's `Emulation` domain was told, so the run can put it back between tests.
  const emulation = tabEmulation(
    (method, params) => send(method, params, sessionId),
    (method, params) => sendRaw(method, params, sessionId),
  );
  // Heard from construction: the session enabled `Runtime` before handing the tab out.
  const consoleCapture = captureConsole(options.connection, sessionId);

  const evaluateRaw = (expression: string) =>
    send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
  const evaluate = async (expression: string): Promise<unknown> =>
    evaluated((await evaluateRaw(expression)).result);

  // A poll that THROWS is a poll that does not hold yet, not a refusal: a click that navigates
  // leaves the next poll reading a document whose `<body>` is not parsed, and
  // `document.body.textContent` throws there once and holds a poll later. The last throw is kept
  // and named at the deadline, so an expression that can never evaluate still says why.
  //
  // A poll the browser REFUSED because the document committed under it is the same "not yet"
  // (#774) — but only while the tab is still there: a closed tab answers with the same text, and
  // still refuses at once. Any other refusal (a dead connection) refuses at once too.
  const tabOpen = (): Promise<boolean> =>
    send('Target.getTargetInfo', { targetId: options.targetId }).then(
      () => true,
      () => false,
    );
  const poll = async (expression: string): Promise<Record<string, unknown> | 'navigated'> => {
    try {
      return (await evaluateRaw(`Boolean(${expression})`)).result ?? {};
    } catch (error) {
      if (navigatedAway(error) && (await tabOpen())) return 'navigated';
      throw error;
    }
  };
  const waitFor = async (expression: string, what: string, timeoutMs = options.loadTimeoutMs) => {
    // Only the PAGE's throw is swallowed: a connection that died still refuses at once.
    let threw: string | undefined;
    for (let waited = 0; waited < timeoutMs; waited += POLL_MS) {
      const answer = await poll(expression);
      if (answer === 'navigated') {
        threw = 'the document committed while the poll was in flight';
        await Bun.sleep(POLL_MS);
        continue;
      }
      threw = thrownIn(answer);
      if (threw === undefined && evaluated(answer) === true) return;
      await Bun.sleep(POLL_MS);
    }
    const last = threw === undefined ? '' : `, and its last poll threw: ${threw}`;
    throw new CdpTimeoutError({ method: `waitFor(${what})${last}`, timeoutMs });
  };

  // One node described: resolved to a page object, asked in the page, released with its group.
  const describeNode = async (
    backendNodeId: number,
    selectors: readonly string[],
  ): Promise<Pick<AxTreeNode, 'html' | 'matches'>> => {
    const objectGroup = 'x-e2e-a11y';
    const resolved = await send('DOM.resolveNode', { backendNodeId, objectGroup }, sessionId);
    const objectId = axRecord(resolved.result?.['object'])?.['objectId'];
    if (typeof objectId !== 'string') return {};
    try {
      const raw = evaluated(
        (
          await send(
            'Runtime.callFunctionOn',
            {
              objectId,
              functionDeclaration: DESCRIBE_NODE,
              arguments: [{ value: selectors }],
              returnByValue: true,
            },
            sessionId,
          )
        ).result,
      );
      const answer = axRecord(typeof raw === 'string' ? JSON.parse(raw) : raw);
      const html = answer?.['html'];
      const matches = answer?.['matches'];
      return {
        ...(typeof html === 'string' ? { html } : {}),
        matches: Array.isArray(matches)
          ? matches.filter((m): m is string => typeof m === 'string')
          : [],
      };
    } finally {
      await send('Runtime.releaseObjectGroup', { objectGroup }, sessionId).catch(() => undefined);
    }
  };

  /** After a load: the document complete (or half the budget spent), the url re-read, audited. */
  const settle = async (): Promise<void> => {
    // The load event may already have fired before the waiter was registered on a same-process
    // navigation, and `answered` can win the race on one too. So the document is asked directly:
    // a `readyState` that is already `complete` resolves at once, and the deadline resolves
    // rather than throwing — a slow page is the app's business, and the assertion after this is
    // what should fail. HALF the budget, because the budget is also the connection's per-call
    // deadline: a page timer of the full budget raced that deadline and lost, reporting a page
    // that never fired `load` as "Runtime.evaluate did not answer" instead.
    await evaluate(`(() => new Promise((resolve) => {
      if (document.readyState === 'complete') { resolve(true); return; }
      const done = () => resolve(true);
      addEventListener('load', done, { once: true });
      setTimeout(done, ${String(Math.floor(options.loadTimeoutMs / 2))});
    }))()`);
    // The app may have redirected, so the committed url is re-read rather than assumed.
    const settled = await evaluate('location.href');
    if (typeof settled === 'string' && settled !== '') current = settled;
    // The document as it settled, before anything replaces it: what a person would land on.
    await options.audit?.navigated();
  };

  const tab: E2eTab = {
    targetId: options.targetId,
    url: () => current,
    async goto(url: string): Promise<unknown> {
      // **The load EVENT is the signal, not the reply.** Chrome drops `Page.navigate`'s own reply
      // whenever the navigation swaps the render process — measured on Chrome 150 against a local
      // server: the page loads, the server is hit, a later `Runtime.evaluate` answers `document
      // .title` from the new document, and the navigate frame never comes back at all. Awaiting
      // the reply therefore waited out the full deadline on the most ordinary navigation there is,
      // `about:blank` → `http://localhost:<port>/`. So the waiter is registered BEFORE the send,
      // and the reply is raced against it rather than depended on.
      const loaded = options.connection.once(
        'Page.loadEventFired',
        sessionId,
        options.loadTimeoutMs,
      );
      // A dropped reply is expected, so its rejection is answered rather than thrown. What the
      // reply is worth reading for is `errorText`, which is the ONLY place a refused navigation is
      // named (an unreachable host loads no page and fires no load event), and `loaderId`, which
      // tells a new document (it has one, and fires the load event) from a fragment jump inside the
      // page on screen (which has neither).
      //
      // A reply that never ARRIVED is neither of those, and must not be read as one: the ordinary
      // navigation this waiter exists for is the render-process swap, which drops the navigate
      // frame and loads the page anyway. Taking the absent reply for "no `loaderId`, so a fragment
      // jump" returned on the page being left (the very bug this waits out) on the case measured
      // first.
      type NavigateReply = {
        readonly kind: 'new-document' | 'fragment' | 'dropped';
        readonly failed: string | undefined;
      };
      const answered = send('Page.navigate', { url }, sessionId).then(
        (answer): NavigateReply => {
          const failed = answer.result?.['errorText'];
          const loader = answer.result?.['loaderId'];
          return {
            kind: typeof loader === 'string' && loader !== '' ? 'new-document' : 'fragment',
            failed: typeof failed === 'string' && failed !== '' ? failed : undefined,
          };
        },
        (): NavigateReply => ({ kind: 'dropped', failed: undefined }),
      );
      // `undefined` when the load event won the race: the document is already there, and the
      // waiter is already answered.
      const reply = await Promise.race([loaded.then(() => undefined), answered]);
      if (reply !== undefined && reply.failed !== undefined) {
        throw new CdpCallFailedError({ method: `Page.navigate to ${url}`, detail: reply.failed });
      }
      // The reply lands BEFORE the new document commits — measured: a `Runtime.evaluate` sent on
      // its heels answers the OLD document with `readyState: complete`, and the frame commits
      // 8-20 ms later. Returning on the reply alone let the waits after `goto` pass on the page
      // being left, and a hover then belonged to the wrong document. The waiter is already up, so a
      // new document is waited for — and so is a dropped reply, which cannot say which it is; a
      // fragment jump is the one that fires no load event, so only it returns at once.
      if (reply?.kind !== 'fragment') await loaded;
      current = url;
      await settle();
      return undefined;
    },
    evaluate,
    async click(selector: string): Promise<void> {
      // In-page rather than a synthesised `Input.dispatchMouseEvent`: the port takes a SELECTOR,
      // and turning one into coordinates means a box model read, a scroll and a hit test — three
      // more CDP calls, each with its own way to be wrong about an element the page can click.
      const clicked = await evaluate(
        `(() => { const el = document.querySelector(${literalOf(selector)}); if (!el) return false; el.click(); return true; })()`,
      );
      if (clicked !== true) {
        throw new CdpCallFailedError({
          method: `click(${selector})`,
          detail: 'no element in the page matches that selector',
        });
      }
    },
    pointerClick: (selector: string) =>
      pointerClickOn(selector, {
        send: (method, params) => send(method, params, sessionId),
        evaluate,
        timeoutMs: options.loadTimeoutMs,
      }),
    async touchDrag(from: TouchPoint, to: TouchPoint, steps = 5): Promise<void> {
      if (!Number.isInteger(steps) || steps < 1) {
        throw new CdpCallFailedError({
          method: `touchDrag(steps: ${String(steps)})`,
          detail: 'steps is the number of moves, a whole number of at least 1',
        });
      }
      // Per tab, switched on by the first drag and left on until `restoreEmulation()`.
      await emulation.touch();
      const touch = (type: string, points: readonly TouchPoint[]) =>
        send(
          'Input.dispatchTouchEvent',
          { type, touchPoints: points.map((p) => ({ x: p.x, y: p.y })) },
          sessionId,
        );
      await touch('touchStart', [from]);
      for (let step = 1; step <= steps; step += 1) {
        const at = (a: number, b: number): number => a + ((b - a) * step) / steps;
        await touch('touchMove', [{ x: at(from.x, to.x), y: at(from.y, to.y) }]);
      }
      await touch('touchEnd', []);
    },
    async press(chord: string): Promise<void> {
      const { down, up } = keyEvents(chord);
      await send('Input.dispatchKeyEvent', down, sessionId);
      await send('Input.dispatchKeyEvent', up, sessionId);
    },
    consoleMessages: () => consoleCapture.messages(),
    clearConsole: () => consoleCapture.clear(),
    offline: (enabled: boolean) => options.offline(enabled),
    async accessibilityTree(request: AxTreeRequest): Promise<readonly AxTreeNode[]> {
      const nodes = toAxTreeNodes((await send(FULL_AX_TREE, {}, sessionId)).result);
      const out: AxTreeNode[] = [];
      for (const node of nodes) {
        // The audit gave up on this read: describing the rest is calls on a page nobody reads.
        if (request.signal?.aborted === true) break;
        const described =
          node.backendNodeId !== undefined && request.describe(node)
            ? await describeNode(node.backendNodeId, request.selectors)
            : {};
        out.push({ ...node, ...described });
      }
      return out;
    },
    async viewport(size: TabViewport): Promise<void> {
      const zoom = size.zoom ?? 1;
      const px = (n: number): boolean => Number.isInteger(n) && n > 0 && n <= VIEWPORT_MAX_PX;
      if (
        !px(size.width) ||
        !px(size.height) ||
        !(zoom >= ZOOM_RANGE[0] && zoom <= ZOOM_RANGE[1])
      ) {
        throw new CdpCallFailedError({
          method: `viewport(${JSON.stringify(size)})`,
          detail: `width and height are whole px from 1 to ${String(VIEWPORT_MAX_PX)}, zoom from ${String(ZOOM_RANGE[0])} to ${String(ZOOM_RANGE[1])}`,
        });
      }
      await emulation.viewport({
        // At least one CSS px: a 0 would turn the override off, not narrow the window.
        width: Math.max(1, Math.round(size.width / zoom)),
        height: Math.max(1, Math.round(size.height / zoom)),
        deviceScaleFactor: zoom,
        mobile: false,
      });
    },
    scripting: (enabled: boolean): Promise<void> => emulation.scripting(enabled),
    restoreEmulation: () => emulation.restore(),
    async reload(): Promise<void> {
      // `Page.reload`, never a `goto` of the last url: the page's own address is what reloads, its
      // hash included, which a client router may have changed since (a modal route's `#/…`). A
      // `goto` there either dropped the hash or, keeping it, was a same-document jump with no load.
      const loaded = options.connection.once(
        'Page.loadEventFired',
        sessionId,
        options.loadTimeoutMs,
      );
      await send('Page.reload', {}, sessionId);
      await loaded;
      await settle();
    },
    waitFor,
    async indexedDbNames(): Promise<readonly string[]> {
      const names = await evaluate(
        '(async () => (await indexedDB.databases()).map((db) => db.name ?? "").sort())()',
      );
      return Array.isArray(names)
        ? names.filter((name): name is string => typeof name === 'string')
        : [];
    },
    async close(): Promise<void> {
      consoleCapture.stop();
      // A browser that died on its own has already abandoned every call; closing the tab is still
      // cleanup, not a second failure. The primary fault stays the test's own timeout.
      try {
        await send('Target.closeTarget', { targetId: options.targetId });
      } catch (error) {
        // Only the dead-connection refusal is cleanup. Any other browser refusal is a real fault.
        if (!(error instanceof CdpCallFailedError) || !error.cause.includes('already closed')) {
          throw error;
        }
      }
      options.audit?.closed();
    },
  };
  // What `addVirtualAuthenticator(tab)` drives: this tab's own session, never a member on the port.
  registerTabPort(tab, { connection: options.connection, sessionId });
  return tab;
}
