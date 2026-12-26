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
/** A minute of those. After it the server was stopped, not restarted, and a visible tab asks slowly. */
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
 *   app's own `404.html`, which carries no script) is not gone to, and the tab waits for the next save.
 *   `told` is the last generation heard of, red ones too: an answer for another one is dropped, and
 *   a question that got none (`missed`) is asked again at the next beat;
 * - `red` is that build's verdict: the bar's button is off while it holds;
 * - the pair in `sessionStorage` stops a second reload for one generation, when a cache answers the
 *   reload with the page from before it. A browser that blocks site data throws there: the reload
 *   goes ahead, since a tab that never refreshes is the worse of the two;
 * - `typed` is each field a person typed in (`inputType`) and what it held before that, so a page
 *   nobody wrote in never asks and an emptied field does. An editable element holds its markup, since
 *   bold changes no text; a lone `<br>` is what a browser leaves in an emptied one. A field taken out
 *   of the page stays listed: it may be put back, and the list ends with the page, at the next save;
 * - `place` keeps the bar where it can be clicked: in the dialog on top, which is what a click in the
 *   corner lands on (its backdrop included), else in the page. A dialog that opens later, or is
 *   removed without closing, is found at the next beat;
 * - a tab opened hidden has no stream until it is shown. One hidden later keeps its own, so a save is
 *   there before it is looked at, until a newer tab takes its place; it stops asking for a server that
 *   is gone after the quick tries. A page that is left gives its stream back.
 */
export const refreshScript = (): string => `(() => {
  if (window.xDevRefresh) return;
  window.xDevRefresh = true;
  const mine = document.currentScript.dataset.generation;
  const typed = new Map();
  let source, timer, bar;
  let heard = 0, failed = 0, resting = false, told = mine, missed = false, red = false;

  const held = (el) => el.isContentEditable ? el.innerHTML.replace(/^<br>$/, '') : el.value;
  const written = () => [...typed].some(([el, before]) => el.isConnected && held(el) !== before);
  const wrote = (before) => (event) => {
    const el = event.composedPath()[0];
    if (event.isTrusted && event.inputType && !typed.has(el)) typed.set(el, before(el));
  };

  const place = () => {
    if (!bar) return;
    const over = document.elementFromPoint(0, 0);
    const home = (over && over.closest('dialog:modal'))
      || [...document.querySelectorAll('dialog:modal')].pop() || document.body;
    if (bar.parentNode !== home) home.append(bar);
  };

  const ask = (text) => {
    if (!bar) {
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
    }
    bar.firstChild.textContent = text;
    bar.lastChild.disabled = red;
    place();
  };

  const changed = async (generation) => {
    if (written()) return ask(${JSON.stringify(REFRESH_MESSAGES['cli.dev.refresh.typed'])});
    let status;
    try {
      const page = await fetch(location.href, { headers: { accept: 'text/html' }, cache: 'no-store' });
      if (!page.ok && !(await page.text()).includes(${JSON.stringify(REFRESH_SCRIPT_PATH)})) status = page.status;
    } catch {
      if (told === generation) missed = true;
      return;
    }
    if (told !== generation) return;
    if (status) return ask(${JSON.stringify(REFRESH_MESSAGES['cli.dev.refresh.fails'])}.replace('{status}', status));
    if (written()) return ask(${JSON.stringify(REFRESH_MESSAGES['cli.dev.refresh.typed'])});
    const once = generation + ' ' + location.pathname + location.search;
    try {
      if (sessionStorage.getItem('x-dev-refresh') === once) return;
      sessionStorage.setItem('x-dev-refresh', once);
    } catch {}
    location.reload();
  };

  const connect = () => {
    clearTimeout(timer);
    if (source) source.close();
    resting = false;
    heard = Date.now();
    source = new EventSource(${JSON.stringify(REFRESH_EVENTS_PATH)});
    source.addEventListener('beat', () => {
      heard = Date.now();
      if (!missed) return;
      missed = false;
      void changed(told);
    });
    source.addEventListener('page', (event) => {
      heard = Date.now();
      failed = 0;
      const { generation, ready } = JSON.parse(event.data);
      red = !ready;
      if (bar) bar.lastChild.disabled = red;
      if (generation === told && !missed) return;
      told = generation;
      missed = false;
      if (ready && generation !== mine) void changed(generation);
    });
    source.addEventListener('rest', () => {
      source.close();
      resting = true;
      if (!document.hidden) timer = setTimeout(connect, ${RESTED_MS});
    });
    source.onerror = () => {
      source.close();
      failed += 1;
      if (failed < ${QUICK_TRIES}) timer = setTimeout(connect, ${RETRY_MS});
      else if (document.hidden) resting = true;
      else timer = setTimeout(connect, ${SLOW_RETRY_MS});
    };
  };
  const stale = () => Date.now() - heard > ${STALE_MS};

  addEventListener('beforeinput', wrote(held), true);
  addEventListener('input', wrote((el) => el.defaultValue || ''), true);
  document.addEventListener('close', place, true);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && (resting || stale())) connect();
  });
  addEventListener('pagehide', () => {
    clearTimeout(timer);
    if (source) source.close();
  });
  addEventListener('pageshow', (event) => { if (event.persisted) connect(); });
  setInterval(() => {
    place();
    if (!resting && stale()) connect();
  }, ${REFRESH_BEAT_MS});
  if (document.hidden) resting = true;
  else connect();
})();
`;
