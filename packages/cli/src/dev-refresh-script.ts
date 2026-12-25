// The browser half of `x dev`'s refresh: the text of `/_x/refresh.js`, in the head of every page
// `x dev` serves and of nothing a build writes. It holds the page's generation, hears of the next one
// over one event stream, and refreshes the tab. The server half is `dev-refresh.ts`.

import { REFRESH_MESSAGES } from './messages-refresh';

/** Under `/_x`, so no app route shadows either one and both answer this machine alone. */
export const REFRESH_SCRIPT_PATH = '/_x/refresh.js';
export const REFRESH_EVENTS_PATH = '/_x/refresh';

/** How often the server says it is there. Well inside the shortest idle cut a proxy or Bun makes. */
export const REFRESH_BEAT_MS = 5_000;

/** Three beats missed: the stream is dead though nobody closed it, as after a laptop's sleep. */
const STALE_MS = REFRESH_BEAT_MS * 3;
/** A restart is seconds long, and the first request that is answered is what the developer waits for. */
const RETRY_MS = 500;
/** A minute of those. After it the server was stopped, not restarted, and the tab asks slowly. */
const QUICK_TRIES = 120;
const SLOW_RETRY_MS = 5_000;
/** A visible tab whose place went to a newer one asks for it back after this. */
const RESTED_MS = 3_000;

/** The tag for a document rendered from `generation`. A file, never inline: `'self'` admits it. */
export const refreshTag = (generation: string): string =>
  `<script defer src="${REFRESH_SCRIPT_PATH}" data-generation="${generation}"></script>`;

/**
 * The script. What each part is for:
 * - `changed` asks for the page before it reloads: an answer that could not refresh itself again (the
 *   app's own `404.html`, which carries no script) is not gone to, and the tab waits for the next save;
 * - the pair in `sessionStorage` stops a second reload for one generation, when a cache answers the
 *   reload with the page from before it;
 * - `typed` holds only what a person typed (`inputType`), so a page nobody wrote in never asks;
 * - a hidden tab opens no stream of its own, and every tab gives its stream back when it is left.
 */
export const refreshScript = (): string => `(() => {
  if (window.xDevRefresh) return;
  window.xDevRefresh = true;
  const mine = document.currentScript.dataset.generation;
  const typed = new Set();
  let source, timer, bar;
  let heard = 0, failed = 0, resting = false, told = mine;

  const holdsText = (el) => {
    const text = el.isContentEditable ? el.textContent : el.value;
    return el.isConnected && !!text && text !== el.defaultValue;
  };
  const written = () => [...typed].some(holdsText);

  const ask = (text) => {
    if (!bar || !bar.isConnected) {
      bar = document.createElement('div');
      bar.lang = 'en';
      bar.setAttribute('role', 'status');
      bar.setAttribute('data-x-dev-refresh', '');
      Object.assign(bar.style, {
        position: 'fixed', insetBlockEnd: '1rem', insetInlineStart: '1rem', zIndex: '2147483647',
        display: 'flex', gap: '1rem', alignItems: 'center', padding: '0.5rem 1rem',
        border: '1px solid', borderRadius: '0.5rem', font: '14px/1.5 system-ui',
        background: 'Canvas', color: 'CanvasText',
      });
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = ${JSON.stringify(REFRESH_MESSAGES['cli.dev.refresh.button'])};
      button.addEventListener('click', () => location.reload());
      bar.append(document.createElement('span'), button);
      (document.querySelector('dialog:modal') || document.body).append(bar);
    }
    bar.firstChild.textContent = text;
  };

  const changed = async (generation) => {
    told = generation;
    if (written()) return ask(${JSON.stringify(REFRESH_MESSAGES['cli.dev.refresh.typed'])});
    try {
      const page = await fetch(location.href, { headers: { accept: 'text/html' }, cache: 'no-store' });
      if (!page.ok && !(await page.text()).includes(${JSON.stringify(REFRESH_SCRIPT_PATH)})) {
        return ask(${JSON.stringify(REFRESH_MESSAGES['cli.dev.refresh.fails'])}.replace('{status}', page.status));
      }
    } catch {
      told = mine;
      return;
    }
    if (told !== generation) return;
    if (written()) return ask(${JSON.stringify(REFRESH_MESSAGES['cli.dev.refresh.typed'])});
    const once = generation + ' ' + location.pathname + location.search;
    if (sessionStorage.getItem('x-dev-refresh') === once) return;
    sessionStorage.setItem('x-dev-refresh', once);
    location.reload();
  };

  const connect = () => {
    clearTimeout(timer);
    if (source) source.close();
    resting = false;
    heard = Date.now();
    source = new EventSource(${JSON.stringify(REFRESH_EVENTS_PATH)});
    source.addEventListener('beat', () => { heard = Date.now(); });
    source.addEventListener('page', (event) => {
      heard = Date.now();
      failed = 0;
      const { generation, ready } = JSON.parse(event.data);
      if (ready && generation !== mine && generation !== told) void changed(generation);
    });
    source.addEventListener('rest', () => {
      source.close();
      resting = true;
      if (!document.hidden) timer = setTimeout(connect, ${RESTED_MS});
    });
    source.onerror = () => {
      source.close();
      failed += 1;
      timer = setTimeout(connect, failed < ${QUICK_TRIES} ? ${RETRY_MS} : ${SLOW_RETRY_MS});
    };
  };
  const stale = () => Date.now() - heard > ${STALE_MS};

  addEventListener('input', (event) => {
    if (event.isTrusted && event.inputType) typed.add(event.composedPath()[0]);
  }, true);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && (resting || stale())) connect();
  });
  addEventListener('pagehide', () => {
    clearTimeout(timer);
    if (source) source.close();
  });
  addEventListener('pageshow', (event) => { if (event.persisted) connect(); });
  setInterval(() => { if (!resting && stale()) connect(); }, ${REFRESH_BEAT_MS});
  if (document.hidden) resting = true;
  else connect();
})();
`;
