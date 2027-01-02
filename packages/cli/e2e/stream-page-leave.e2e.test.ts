// A page somebody left, in a real Chrome over HTTP/1.1: its `.stream()` of an `llm()` or an
// `agent()` ends, the model call behind it with it, and the page that comes back out of the
// back/forward cache says so and can ask again. Without that each such page kept a connection, and
// the next navigation waited for one of the six. The server's own count is what a test waits on.
//
//   bun test ./packages/cli/e2e/stream-page-leave.e2e.test.ts

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun ships no directory-removal API, and the bundle's directory is this process's own.
import { rm } from 'node:fs/promises';
// why: Bun ships no path API; the entry is written inside the package, where an island resolves.
import { join } from 'node:path';
import { toRoute } from '@ultimat3/action';
import type { Provider } from '@ultimat3/ai';
import {
  agent,
  definePrompt,
  llm,
  providerGateway,
  registerModel,
  scriptedProvider,
} from '@ultimat3/ai';
import { installAiGateway } from '@ultimat3/ai/adapter';
import { defineHttpConfig, httpServer } from '@ultimat3/http';
import { allow } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import { findChrome } from '@ultimat3/scraping/cdp';
import type { E2eBrowserLease, E2eTab } from '@ultimat3/testing';
import {
  E2E_BROWSER_OPEN_MS,
  E2E_TAB_OPEN_MS,
  leaseE2eBrowser,
  openE2eBrowser,
  openE2eBrowserIfAvailable,
} from '@ultimat3/testing';

const TIMEOUT_MS = 60_000;
const WAIT_MS = 10_000;
const MODEL = 'page-leave-model';
const ENTRY_DIR = join(import.meta.dir, '..', '.tmp', `stream-page-leave-${process.pid}`);

const required = process.env['E2E_BROWSER_REQUIRED'] === '1';
const noBrowser = (await findChrome(process.env)) === undefined && !required;

/** What the page runs: the typed client, a button, the text as it lands and how the read ended. */
const PAGE_SCRIPT = `
import { rpc } from '@ultimat3/action';
const api = rpc({ baseUrl: '' });
const at = (id) => document.getElementById(id);
addEventListener('pageshow', (event) => { at('shown').textContent = event.persisted ? 'from the cache' : 'loaded'; });
at('ask').addEventListener('click', async () => {
  at('ask').disabled = true;
  at('text').textContent = '';
  at('state').textContent = 'writing';
  try {
    const stream = api[document.body.dataset.action].stream({ topic: 'tides' });
    for (;;) {
      const step = await stream.next();
      if (step.done) { at('text').textContent = step.value.title; break; }
      at('text').textContent += step.value.text ?? step.value.name ?? '';
    }
    at('state').textContent = 'finished';
  } catch (error) {
    at('state').textContent = 'stopped: ' + error.code;
  }
  at('ask').disabled = false;
});
`;

const page = (action: string): Response =>
  new Response(
    `<!doctype html><html lang="en"><title>${action}</title><body data-action="${action}"><main>
<h1>${action}</h1><button id="ask">Ask</button><p id="text"></p><p id="state"></p><p id="shown"></p>
</main><script type="module" src="/page.js"></script></body></html>`,
    { headers: { 'content-type': 'text/html' } },
  );

/** Every model call the server made, and whether it was ended; `answer` lets the next ones finish. */
const calls: { signal: AbortSignal | undefined; ended: Promise<void> }[] = [];
let answer = false;
let holding = Promise.withResolvers<void>();
const open = (): number => calls.filter((call) => call.signal?.aborted !== true).length;

const scripted = (turns: Parameters<typeof scriptedProvider>[0]['turns']): Provider =>
  scriptedProvider({ turns });

/** A provider that says something and then thinks for good, until its own signal ends it. */
const held: Provider = {
  name: 'held',
  models: [MODEL],
  async *stream(request) {
    // A streamed answer is the text itself, read as JSON at its end.
    if (answer) return yield* scripted([{ text: '{"title":"Tides"}' }]).stream(request);
    const ended = track(request.signal);
    yield { type: 'text', text: 'The moon ' };
    await ended;
    request.signal?.throwIfAborted();
  },
  async generate(request) {
    if (answer) return scripted([{ answer: { title: 'Tides' } }]).generate(request);
    // An agent's first turn asks for its tool, so the page has something to show; the next is held.
    if (request.messages.length === 1) return scripted([{ call: 'lookup' }]).generate(request);
    await track(request.signal);
    request.signal?.throwIfAborted();
    return expect.unreachable('only its signal ends a held call');
  },
};

function track(signal: AbortSignal | undefined): Promise<void> {
  const ended = new Promise<void>((resolve) => {
    signal?.addEventListener('abort', () => resolve(), { once: true });
  });
  calls.push({ signal, ended });
  holding.resolve();
  return ended;
}

const Input = t.object({ topic: t.string });
const Output = t.object({ title: t.string });
const prompt = (id: string) =>
  definePrompt<{ topic: string }>({ id, version: '1.0.0', template: 'Write about {{topic}}.' });

describe.skipIf(noBrowser)('a page left while a model writes to it', () => {
  let lease: E2eBrowserLease | undefined;
  let tab: E2eTab;
  let server: ReturnType<typeof Bun.serve> | undefined;
  let base = '';

  beforeAll(async () => {
    const usd = { minor: 100, currency: 'USD' };
    registerModel({
      id: MODEL,
      family: 'test',
      contextWindow: 100_000,
      maxOutput: 8_000,
      inputPerMillion: usd,
      outputPerMillion: usd,
      cacheReadPerMillion: usd,
      cacheWritePerMillion: usd,
      cacheMinimumTokens: 1_024,
      reasoning: { effort: false, adaptive: false, disableThinkingUpTo: undefined },
      input: [],
    });
    installAiGateway(providerGateway({ defaultModel: MODEL, providers: [held], breaker: 'off' }));
    const vars = ({ input }: { readonly input: { readonly topic: string } }) => input;
    const shared = { input: Input, output: Output, vars, policy: allow() } as const;
    const summarize = llm({ ...shared, prompt: prompt('leave-llm') }).named('summarize');
    const lookup = {
      name: 'lookup',
      description: 'Look it up',
      mcp: { expose: true },
      run: () => Promise.resolve('found'),
    };
    const write = agent({ ...shared, prompt: prompt('leave-agent'), tools: [lookup] }).named(
      'write',
    );

    await Bun.write(join(ENTRY_DIR, 'page.ts'), PAGE_SCRIPT);
    const built = await Bun.build({
      entrypoints: [join(ENTRY_DIR, 'page.ts')],
      target: 'browser',
      format: 'esm',
    });
    const script = await built.outputs[0]?.text();
    const pipeline = httpServer({
      routes: [toRoute(summarize), toRoute(write)],
      role: 'web',
      config: defineHttpConfig({ dev: false, buildId: null, rateLimit: { enabled: false } }),
    });
    server = Bun.serve({
      port: 0,
      idleTimeout: 60,
      fetch(request) {
        const { pathname } = new URL(request.url);
        if (pathname === '/page.js')
          return new Response(script, { headers: { 'content-type': 'text/javascript' } });
        if (pathname.startsWith('/api/')) return pipeline.fetch(request);
        return page(pathname.split('/')[1] ?? '');
      },
    });
    base = `http://localhost:${String(server.port)}`;
    lease = leaseE2eBrowser('cli:stream-page-leave', () =>
      required ? openE2eBrowser() : openE2eBrowserIfAvailable(),
    );
    const browser = await lease.opened;
    if (browser === undefined) expect.unreachable('a browser was found and then would not open');
    tab = await browser.session.newTab();
  }, E2E_BROWSER_OPEN_MS + E2E_TAB_OPEN_MS);

  afterAll(async () => {
    await tab?.close();
    await lease?.release();
    await server?.stop(true);
    await rm(ENTRY_DIR, { recursive: true, force: true });
  }, E2E_BROWSER_OPEN_MS);

  beforeEach(() => {
    calls.length = 0;
    answer = false;
  });

  const says = (id: string, text: string): Promise<void> =>
    tab.waitFor(
      `document.getElementById('${id}')?.textContent === ${JSON.stringify(text)}`,
      `#${id} to say "${text}"`,
      WAIT_MS,
    );

  /** Open the page, press, and wait for the first words and for the call that holds the rest. */
  const ask = async (path: string, first: string): Promise<void> => {
    holding = Promise.withResolvers<void>();
    await tab.goto(`${base}${path}`);
    await tab.click('#ask');
    await says('text', first);
    await holding.promise;
  };

  test.each([
    ['an llm()', 'summarize', 'The moon '],
    ['an agent()', 'write', 'lookuplookup'],
  ])(
    '%s: the model call ends, and the page comes back stopped, its button ready',
    async (_, action, first) => {
      await ask(`/${action}`, first);
      await tab.goto(`${base}/elsewhere`);
      // The server heard it: what the provider was handed is aborted, and nothing else is running.
      const [call] = calls;
      await call?.ended;
      expect({ calls: calls.length, open: open() }).toEqual({ calls: 1, open: 0 });

      await tab.evaluate('history.back()');
      await says('shown', 'from the cache');
      await says('state', 'stopped: X_ABORTED');
      // What had arrived is still there, and nothing was asked again by itself.
      await says('text', first);
      expect(await tab.evaluate('document.getElementById("ask").disabled')).toBe(false);
      expect(calls).toHaveLength(1);

      answer = true;
      await tab.click('#ask');
      await says('state', 'finished');
      await says('text', 'Tides');
    },
    TIMEOUT_MS,
  );

  test(
    'page after page left like that, the next one still has a connection to load by',
    async () => {
      // Six are what Chrome opens to one origin over HTTP/1.1; the eighth page needs one too.
      for (let left = 0; left < 7; left += 1) await ask(`/summarize/${String(left)}`, 'The moon ');
      await tab.goto(`${base}/elsewhere`);
      await Promise.all(calls.map((call) => call.ended));
      expect({ calls: calls.length, open: open() }).toEqual({ calls: 7, open: 0 });
    },
    TIMEOUT_MS,
  );
});
