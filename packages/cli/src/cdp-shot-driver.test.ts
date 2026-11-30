// The raw-CDP shot driver against a fake WIRE, not a fake page: every call goes through the real
// `cdpConnectOver` framing, so what is asserted is the CDP a real browser would receive. A real
// Chrome drives the same code in `e2e/cdp-shot.e2e.test.ts`.
import { describe, expect, test } from 'bun:test';
// why: a throwaway executable script is the fake browser; Bun has no mkdtemp, chmod or recursive rm of its own.
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
// why: the scratch directory lives under the OS temp dir, which Bun does not expose.
import { tmpdir } from 'node:os';
// why: joining the script and marker paths.
import { join } from 'node:path';
import { LAUNCH_TEST_MS, launchChrome } from '@ultimat3/scraping/cdp';
import { allowHost } from '@ultimat3/testing';
import { cdpShotDriver } from './cdp-shot-driver';
import { attach, evaluating, fakeWire, init, opened } from './cdp-shot-wire-fixture';

const element = (over: Record<string, unknown> = {}) =>
  JSON.stringify([
    {
      tag: 'button',
      attrs: [['id', 'go']],
      text: 'Go',
      value: '',
      visible: true,
      enabled: true,
      box: { x: 10, y: 20, width: 100, height: 40 },
      hitTarget: true,
      ...over,
    },
  ]);

describe('unit · a session is one page, configured before it loads anything', () => {
  test('attaches, turns the domains on and sizes the viewport, in that order', async () => {
    const { wire } = await opened();
    expect(wire.methods()).toEqual([
      'Target.createTarget',
      'Target.attachToTarget',
      'Target.attachToBrowserTarget',
      'Runtime.enable',
      'Page.enable',
      'Network.enable',
      'Fetch.enable',
      'Fetch.enable',
      'Emulation.setDeviceMetricsOverride',
      'Emulation.setScrollbarsHidden',
    ]);
    const metrics = wire.calls.find((call) => call.method === 'Emulation.setDeviceMetricsOverride');
    expect(metrics?.params).toMatchObject({ width: 800, height: 600 });
    expect(metrics?.sessionId).toBe('S1');
    // Interception on the page AND on the browser, so a popup is screened too.
    const fetches = wire.calls.filter((call) => call.method === 'Fetch.enable');
    expect(fetches.map((call) => call.sessionId)).toEqual(['S1', 'B1']);
  });

  // A classic scrollbar took 15px of the layout, so a "1440" picture was of a 1425px page, and a
  // full-page capture (cut to the content size) came back 1425 wide.
  test('scrollbars are hidden, so the page lays out at the full declared width', async () => {
    const { wire } = await opened(attach, { viewport: { width: 1440, height: 900 } });
    const hidden = wire.calls.find((call) => call.method === 'Emulation.setScrollbarsHidden');
    expect(hidden?.params).toEqual({ hidden: true });
    expect(hidden?.sessionId).toBe('S1');
  });

  test('cookies are set on the page before the first navigation', async () => {
    const { wire } = await opened(attach, {
      cookies: [{ name: 'consent', value: 'granted', url: 'http://localhost:4321/' }],
    });
    const cookie = wire.calls.find((call) => call.method === 'Network.setCookie');
    expect(cookie?.params).toEqual({
      name: 'consent',
      value: 'granted',
      url: 'http://localhost:4321/',
    });
    expect(wire.methods()).toContain('Network.enable');
    expect(wire.methods()).toContain('Network.setCookie');
    expect(wire.methods().indexOf('Network.setCookie')).toBeGreaterThan(
      wire.methods().indexOf('Network.enable'),
    );
  });

  test('a prefixed cookie reaches the browser with its Secure and Path', async () => {
    const url = 'http://localhost:4321/';
    const { wire } = await opened(attach, {
      cookies: [{ name: '__Host-session', value: 's', url, secure: true, path: '/' }],
    });
    const cookie = wire.calls.find((call) => call.method === 'Network.setCookie');
    expect(cookie?.params).toEqual({
      name: '__Host-session',
      value: 's',
      url,
      secure: true,
      path: '/',
    });
  });

  test('a session asks for its own viewport and headers before the first navigation', async () => {
    const { wire } = await opened(attach, {
      viewport: { width: 390, height: 844 },
      headers: { 'accept-language': 'es-co' },
    });
    const headers = wire.calls.find((call) => call.method === 'Network.setExtraHTTPHeaders');
    expect(headers?.params).toEqual({ headers: { 'accept-language': 'es-co' } });
    expect(headers?.sessionId).toBe('S1');
    const metrics = wire.calls.find((call) => call.method === 'Emulation.setDeviceMetricsOverride');
    expect(metrics?.params).toMatchObject({ width: 390, height: 844 });
  });

  test('close ends the launched browser once, however often it is called', async () => {
    const { session, closedCount } = await opened();
    await session.close();
    await session.close();
    expect(closedCount()).toBe(1);
  });

  test(
    'close REAPS a launched browser: its forked processes are gone and its profile stays removed',
    async () => {
      // A real process behind the fake wire. Its child ignores SIGTERM and re-creates the profile
      // every 20 ms — Chrome's network process did that after 6 and 12 of 30 closes — so only a
      // close that awaits the launcher's `closed()` leaves nothing behind.
      const dir = await mkdtemp(join(tmpdir(), 'x-shot-fake-'));
      const fake = join(dir, 'chrome');
      const script = [
        '#!/bin/bash',
        'for a in "$@"; do case "$a" in --user-data-dir=*) PROFILE="$(cut -d= -f2- <<<"$a")";; esac; done',
        `( trap '' TERM; while true; do mkdir -p "$PROFILE"; echo x >"$PROFILE/late"; sleep 0.02; done ) &`,
        'echo "$! $PROFILE" >"$(dirname "$0")/forked"',
        `read -r -d '' _ <&3`,
        `printf '{"id":1,"result":{}}\\0' >&4`,
        'sleep 30',
      ].join('\n');
      await writeFile(fake, script, 'utf8');
      await chmod(fake, 0o755);
      try {
        const wire = fakeWire(attach);
        const driver = cdpShotDriver({
          executablePath: fake,
          launch: async (executable, timeoutMs) => ({
            ...(await launchChrome({ executable, timeoutMs })),
            connection: wire.connection,
          }),
        });
        const session = await driver.open(init());

        await session.close();

        const [pid, profile] = (await Bun.file(join(dir, 'forked')).text()).trim().split(' ');
        let alive = true;
        try {
          process.kill(Number(pid), 0);
        } catch {
          alive = false;
        }
        expect(alive).toBe(false);
        // Read at once, never after a wait: the only writer is the process just proven dead, so no
        // later write can come, and a `late` file here is one the close removed too early.
        expect(await Bun.file(join(profile ?? '', 'late')).exists()).toBe(false);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    LAUNCH_TEST_MS,
  );

  test('an attached browser is closed too — it is somebody else’s bill', async () => {
    const wire = fakeWire(attach);
    const driver = cdpShotDriver({
      cdpUrl: 'http://sidecar:9222',
      fetchJson: async (url) => {
        expect(url).toBe('http://sidecar:9222/json/version');
        return { webSocketDebuggerUrl: 'ws://sidecar:9222/devtools/browser/abc' };
      },
      connect: async (endpoint) => {
        expect(endpoint).toBe('ws://sidecar:9222/devtools/browser/abc');
        return wire.connection;
      },
    });
    const session = await driver.open(init());
    await session.close();
    expect(wire.methods()).toContain('Browser.close');
  });

  // A sidecar that accepts the socket and never answers `/json/version` held `x shot` forever: the
  // discovery fetch carried no signal, so the session's own deadline never reached it.
  test('a sidecar that never answers /json/version is X_CDP_CALL_FAILED within the deadline', async () => {
    const hung = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => new Promise<Response>(() => undefined),
    });
    allowHost(`127.0.0.1:${hung.port}`);
    try {
      const error = await cdpShotDriver({ cdpUrl: `http://127.0.0.1:${hung.port}` })
        .open(init({ timeoutMs: 50 }))
        .catch((e: unknown) => e);
      expect(error).toBeUltimateError('X_CDP_CALL_FAILED');
      expect(String((error as Error).message)).toContain('/json/version');
    } finally {
      await hung.stop(true);
    }
  });

  test('no binary and no endpoint is X_CDP_BROWSER_MISSING, not a launch of nothing', async () => {
    const error = await cdpShotDriver({})
      .open(init())
      .catch((e: unknown) => e);
    expect(error).toBeUltimateError('X_CDP_BROWSER_MISSING');
  });
});

describe('unit · the allow list is enforced in the browser', () => {
  test('a goto to another host is refused before Page.navigate is sent', async () => {
    const { page, wire } = await opened();
    const error = await page.goto('http://169.254.169.254/latest').catch((e: unknown) => e);
    expect(error).toBeUltimateError('X_SHOT_HOST_REFUSED');
    expect(wire.methods()).not.toContain('Page.navigate');
  });

  test('a paused request off the list is failed and recorded as refused; one on it continues', async () => {
    const { page, wire } = await opened();
    wire.emit('Fetch.requestPaused', {
      requestId: 'F1',
      networkId: 'N1',
      resourceType: 'Image',
      request: { url: 'http://evil.test/x.png', method: 'GET' },
    });
    wire.emit('Fetch.requestPaused', {
      requestId: 'F2',
      networkId: 'N2',
      resourceType: 'Script',
      request: { url: 'http://localhost:3000/app.js', method: 'GET' },
    });
    await Bun.sleep(0);
    const failed = wire.calls.find((call) => call.method === 'Fetch.failRequest');
    const continued = wire.calls.find((call) => call.method === 'Fetch.continueRequest');
    expect(failed?.params).toEqual({ requestId: 'F1', errorReason: 'BlockedByClient' });
    expect(continued?.params).toEqual({ requestId: 'F2' });
    expect(page.network()).toEqual([
      expect.objectContaining({
        url: 'http://evil.test/x.png',
        resourceType: 'image',
        refused: 'host',
      }),
    ]);
  });
});

describe('unit · what the page saw is its own, and bounded', () => {
  test('console lines and exceptions on this session are kept; another session’s are not', async () => {
    const { page, wire } = await opened();
    wire.emit('Runtime.consoleAPICalled', {
      type: 'warning',
      args: [
        { type: 'string', value: 'slow' },
        { type: 'number', value: 3 },
      ],
    });
    wire.emit('Runtime.consoleAPICalled', { type: 'error', args: [{ value: 'theirs' }] }, 'S2');
    wire.emit('Runtime.exceptionThrown', {
      exceptionDetails: {
        text: 'Uncaught',
        exception: {
          className: 'TypeError',
          description: 'TypeError: x is null\n    at island.js:1:2',
        },
      },
    });
    expect(page.console().map((line) => [line.level, line.text])).toEqual([['warn', 'slow 3']]);
    expect(page.pageErrors()).toEqual([
      expect.objectContaining({
        message: 'x is null',
        stack: expect.stringContaining('island.js'),
      }),
    ]);
  });

  test('a response fills in its request’s status', async () => {
    const { page, wire } = await opened();
    wire.emit('Network.requestWillBeSent', {
      requestId: 'N1',
      type: 'Document',
      request: { url: 'http://localhost:3000/', method: 'GET' },
    });
    wire.emit('Network.responseReceived', { requestId: 'N1', response: { status: 200 } });
    expect(page.network()).toEqual([
      expect.objectContaining({
        url: 'http://localhost:3000/',
        status: 200,
        resourceType: 'document',
      }),
    ]);
    expect(page.networkDropped()).toBe(0);
  });
});

describe('unit · navigation', () => {
  test('goto waits for the load event and reads back where the page landed', async () => {
    const wire = fakeWire(
      evaluating((e) => (e === 'location.href' ? 'http://localhost:3000/in' : 'complete')),
    );
    const driver = cdpShotDriver({
      executablePath: '/c',
      launch: async () => ({ connection: wire.connection, close: async () => undefined }),
    });
    const { page } = await driver.open(init());
    const going = page.goto('http://localhost:3000/');
    await Bun.sleep(0);
    wire.emit('Page.loadEventFired', {});
    await going;
    expect(page.url()).toBe('http://localhost:3000/in');
  });

  test('an errorText on the navigate reply is a refusal naming the url', async () => {
    const { page } = await opened((call) =>
      call.method === 'Page.navigate' ? { errorText: 'net::ERR_CONNECTION_REFUSED' } : attach(call),
    );
    const error = await page.goto('http://localhost:1/').catch((e: unknown) => e);
    expect(error).toBeUltimateError('X_CDP_CALL_FAILED');
    expect((error as { cause: string }).cause).toContain('ERR_CONNECTION_REFUSED');
  });
});

describe('unit · acting on an element', () => {
  test('click waits for a still element, then presses the mouse at its centre', async () => {
    const { page, wire } = await opened(evaluating(() => element()));
    await page.click('#go');
    const mouse = wire.calls.filter((call) => call.method === 'Input.dispatchMouseEvent');
    expect(mouse.map((call) => [call.params['type'], call.params['x'], call.params['y']])).toEqual([
      ['mouseMoved', 60, 40],
      ['mousePressed', 60, 40],
      ['mouseReleased', 60, 40],
    ]);
  });

  test('nothing matching is X_SHOT_ELEMENT_MISSING at the deadline', async () => {
    const { page } = await opened(evaluating(() => '[]'));
    const error = await page.waitFor('#nope', { timeout: 500 }).catch((e: unknown) => e);
    expect(error).toBeUltimateError('X_SHOT_ELEMENT_MISSING');
  });

  test('a covered element is X_SHOT_ELEMENT_UNREADY, naming what is wrong', async () => {
    const { page } = await opened(evaluating(() => element({ hitTarget: false })));
    const error = await page.click('#go', { timeout: 500 }).catch((e: unknown) => e);
    expect(error).toBeUltimateError('X_SHOT_ELEMENT_UNREADY');
    expect((error as { cause: string }).cause).toContain('covered');
  });

  test('a bad chord sends no key at all', async () => {
    const { page, wire } = await opened();
    const error = await page.press('Ctrl+K').catch((e: unknown) => e);
    expect(error).toBeUltimateError('X_SHOT_KEY_INVALID');
    expect(wire.methods()).not.toContain('Input.dispatchKeyEvent');
  });

  test('type focuses the field, then sends one key per character', async () => {
    const { page, wire } = await opened(
      evaluating((e) => (e.includes('focus()') ? undefined : element())),
    );
    await page.type('#go', 'hi');
    const keys = wire.calls.filter((call) => call.method === 'Input.dispatchKeyEvent');
    expect(keys.map((call) => [call.params['type'], call.params['text']])).toEqual([
      ['keyDown', 'h'],
      ['keyUp', undefined],
      ['keyDown', 'i'],
      ['keyUp', undefined],
    ]);
  });

  test('focus waits for the element, then focuses it and sends no key', async () => {
    const { page, wire } = await opened(
      evaluating((e) => (e.includes('focus()') ? undefined : element())),
    );
    await page.focus('#go');
    const expressions = wire.calls
      .filter((call) => call.method === 'Runtime.evaluate')
      .map((call) => String(call.params['expression']));
    expect(expressions.at(-1)).toBe('document.querySelector("#go")?.focus()');
    expect(wire.methods()).not.toContain('Input.dispatchKeyEvent');
  });

  test('what the page threw is the refusal, by its first line', async () => {
    const { page } = await opened((call) =>
      call.method === 'Runtime.evaluate'
        ? {
            exceptionDetails: {
              text: 'Uncaught',
              exception: { description: 'TypeError: boom\n    at <anonymous>:1:1' },
            },
          }
        : attach(call),
    );
    const error = await page.evaluate('boom()').catch((e: unknown) => e);
    expect(error).toBeUltimateError('X_CDP_CALL_FAILED');
    expect((error as { cause?: unknown }).cause).toContain('TypeError: boom');
    expect((error as { cause?: unknown }).cause).not.toContain('<anonymous>');
  });
});

describe('unit · capture and emulation', () => {
  test('a screenshot is the PNG bytes the browser sent', async () => {
    const { page } = await opened((call) =>
      call.method === 'Page.captureScreenshot' ? { data: btoa('\x89PNG') } : attach(call),
    );
    expect([...(await page.screenshot())]).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });

  test('a full-page capture clips to the document, not the viewport', async () => {
    const { page, wire } = await opened((call) => {
      if (call.method === 'Page.getLayoutMetrics')
        return { cssContentSize: { width: 800, height: 2400.5 } };
      if (call.method === 'Page.captureScreenshot') return { data: btoa('x') };
      return attach(call);
    });
    await page.screenshot({ fullPage: true });
    const shot = wire.calls.find((call) => call.method === 'Page.captureScreenshot');
    expect(shot?.params).toMatchObject({
      clip: { x: 0, y: 0, width: 800, height: 2401, scale: 1 },
      captureBeyondViewport: true,
    });
  });

  test('a full-page capture is never narrower than the viewport it was laid out in', async () => {
    const { page, wire } = await opened(
      (call) => {
        if (call.method === 'Page.getLayoutMetrics')
          return { cssContentSize: { width: 1425, height: 3000 } };
        if (call.method === 'Page.captureScreenshot') return { data: btoa('x') };
        return attach(call);
      },
      { viewport: { width: 1440, height: 900 } },
    );
    await page.screenshot({ fullPage: true });
    const shot = wire.calls.find((call) => call.method === 'Page.captureScreenshot');
    expect(shot?.params).toMatchObject({ clip: { x: 0, y: 0, width: 1440, height: 3000 } });
  });

  test('fullPage beside a clip is refused rather than resolved in silence', async () => {
    const { page } = await opened();
    const error = await page
      .screenshot({ fullPage: true, clip: { x: 0, y: 0, width: 10, height: 10 } })
      .catch((e: unknown) => e);
    expect(error).toBeUltimateError('X_INVARIANT');
  });

  test('prepare registers the script for every new document, before anything loads', async () => {
    const { page, wire } = await opened();
    await page.prepare('window.__seen = true;');
    const added = wire.calls.find(
      (call) => call.method === 'Page.addScriptToEvaluateOnNewDocument',
    );
    expect(added?.params).toEqual({ source: 'window.__seen = true;' });
    expect(added?.sessionId).toBe('S1');
  });

  test('a capture the browser answered without image data is refused, never empty bytes', async () => {
    const { page } = await opened();
    const error = await page.screenshot().catch((e: unknown) => e);
    expect(error).toBeUltimateError('X_CDP_CALL_FAILED');
  });

  test("'no-preference' clears the emulated scheme instead of setting one", async () => {
    const { page, wire } = await opened();
    await page.colorScheme('dark');
    await page.colorScheme('no-preference');
    const media = wire.calls.filter((call) => call.method === 'Emulation.setEmulatedMedia');
    expect(media.map((call) => call.params['features'])).toEqual([
      [{ name: 'prefers-color-scheme', value: 'dark' }],
      [],
    ]);
  });

  test('accessibility answers the browser-computed role and name of each match', async () => {
    const { page } = await opened((call) => {
      if (call.method === 'DOM.getDocument') return { root: { nodeId: 1 } };
      if (call.method === 'DOM.querySelectorAll') return { nodeIds: [7] };
      if (call.method === 'DOM.describeNode') return { node: { backendNodeId: 70 } };
      if (call.method === 'Accessibility.getPartialAXTree') {
        return {
          nodes: [
            {
              ignored: false,
              role: { value: 'button' },
              name: { value: 'Save' },
              properties: [{ name: 'focused', value: { value: true } }],
            },
          ],
        };
      }
      return attach(call);
    });
    expect(await page.accessibility('button')).toEqual([
      { role: 'button', name: 'Save', focused: true, ignored: false },
    ]);
  });
});
