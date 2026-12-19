// What a rendered document makes the browser fetch and execute, in bytes: every script it runs,
// every chunk an island pulls in, with the framework's injected runtime set aside. The comparison
// against a route's budget is `budgets.ts`'s; this file only measures.

// why: Bun ships no path API; `join` builds the host-separator path to an emitted file.
import { join } from 'node:path';
import { themeScriptBody } from '@ultimat3/render';
import { stylesheetRequests } from './budgets-requests';
import {
  artifactPath,
  carriesJson,
  ENTRY_ATTR,
  HREF_ATTR,
  loadedBy,
  MODULEPRELOAD_TAG,
  SCRIPT_TAG,
  SRC_ATTR,
} from './budgets-scan';
import { SW_REGISTER_PATH } from './sw-artifacts';

/** What `measureDocumentJs` needs beyond the document and the artifact — both for served pages. */
export interface MeasureOptions {
  /**
   * Scripts a document names that the PROCESS serves and the static artifact does not carry, by
   * URL: the page boot (`/_x/assets/page-boot/<id>.js`). Charged like any `<script src>` —
   * ledger #28.
   */
  readonly served?: ReadonlyMap<string, string>;
  /**
   * The page boot's path prefix and the runtime chunks it supplies (#505): on a document carrying
   * the boot an island awaits the runtime the boot installs and never imports the chunk, so the
   * chunk is not charged there. A document without the boot is charged for it as before.
   */
  readonly boot?: { readonly prefix: string; readonly supplies: ReadonlySet<string> };
}

/** Whether a `<script src>` in `html` is the page boot `boot.prefix` names. */
function carriesBoot(html: string, boot: MeasureOptions['boot']): boolean {
  if (boot === undefined) return false;
  for (const match of html.matchAll(SCRIPT_TAG)) {
    const src = SRC_ATTR.exec(match.groups?.['attrs'] ?? '')?.groups?.['src'];
    if (src !== undefined && artifactPath(src)?.startsWith(boot.prefix) === true) return true;
  }
  return false;
}

/** One executable module the document names, and what it weighs on disk. */
export interface MeasuredEntry {
  readonly url: string;
  readonly bytes: number;
}

export interface MeasuredJs {
  /** The app's own executable bytes — what `budget.js` is a promise about. */
  readonly jsBytes: number;
  /** The framework's injected runtime, counted separately so it is reported and never charged. */
  readonly frameworkBytes: number;
  /** The app's inline script bytes — the part of `jsBytes` that is not a file in `entries`. */
  readonly inlineBytes: number;
  /** Every APP `src=`/`data-x-entry=` module, so a finding can name the heaviest by file. */
  readonly entries: readonly MeasuredEntry[];
  /** Distinct same-origin script files the document fetches, framework files included. */
  readonly scriptRequests: number;
  /** Distinct same-origin stylesheets it links (`budgets-requests.ts`). */
  readonly styleRequests: number;
}

/**
 * Scripts the FRAMEWORK injects into a document, which a route's `budget.js` does not answer for.
 * `budget.js` is a promise about the APP's JavaScript: an author can delete an import, move one
 * behind `hydrate: 'interaction'` or drop an island, and can do NOTHING about a file the build
 * writes into every document it renders. Charging it made `js: '0kb'` — the budget `x new`
 * scaffolds on `site/` — unreachable for any installable app, and the `fix:` it printed named an
 * import chain of one entry the author never wrote.
 *
 * It was also not a stable number. `/x-sw-register.js` is written AFTER the documents that name
 * it are weighed (`prerender.ts` emits the worker last, because its precache manifest is built
 * from their content hashes), so a clean `.x/` measured a file that did not exist and recorded 0,
 * and the next build measured the one before it and recorded 250. Same commit, green then red,
 * decided by whether anything had cleaned the output directory.
 *
 * ENUMERATED, and it is one entry — the service-worker register is the only framework
 * `<script src>` EXEMPTED, not the only one emitted. Three framework scripts are deliberately
 * CHARGED. The page boot (plan 101: the page client, the principal fence, the sync target) is
 * framework-emitted too, and charged by decision (DX ledger #28, 2026-09-22): it ships only on a
 * page that hydrates something, so it is part of the interactivity the app opted into, and
 * `examples/dummy`'s route budgets already include it. `render/src/hydrate.ts`'s inline module
 * runtime is charged for the same reason — it exists only when the page ships an island, and a
 * page with a `0kb` budget has none. `island-props.ts`' `<script type="application/json">` is
 * excluded as data, by `carriesJson`, not by this set. A further entry joins this set by a
 * decision, here, with the register's argument: every document carries it and no author can
 * remove it.
 *
 * `/x-client-errors.js` (`clientErrors.enabled`, plan 101, 24) is NOT here, and needs no entry: it
 * rides `app/` documents a served process renders, and the static export this measures never names
 * it (no route there receives a report). Measured 2026-11-03: 1,961 B (962 B gzip) per served
 * `app/` document of an app that turned it on, and 0 B for every other document.
 *
 * `/x-client-vitals.js` (`clientErrors.vitals`, plan 101, 41) is NOT here either, and is CHARGED:
 * the app opted in per surface and can opt out, the page boot's argument. A weighed `app/` page
 * is measured as served (`prerender-served.ts` hands its bytes in `served`), and a `site/` page
 * that lists it is exported carrying it, so it is weighed off disk. Measured 2026-11-06: 1,202 B
 * (633 B gzip) per document on a listed surface, 0 B everywhere else.
 */
export const FRAMEWORK_SCRIPTS: ReadonlySet<string> = new Set([SW_REGISTER_PATH]);

/**
 * The inline bodies the boot puts in EVERY document, keyed by the same argument as
 * `FRAMEWORK_SCRIPTS`: the author cannot edit, delete or move them, so charging one against a
 * `0kb` budget is a finding nobody can act on. Today that is the no-flash theme script, in each
 * of its three fallbacks (`theme-boot.ts` uses `themeScript`'s defaults for everything else, so
 * these are the exact strings a document carries). The hydration runtime is NOT here — it exists
 * only when the page ships an island, and is the cost of the app's own interactivity.
 */
export const FRAMEWORK_INLINE_SCRIPTS: ReadonlySet<string> = new Set(
  (['light', 'dark', 'system'] as const).map((fallback) => themeScriptBody({ fallback })),
);

/**
 * What a rendered document actually makes the browser execute: the bytes of every inline script
 * the parser will run, the size of every file a `src` points at, and the size of every island
 * chunk it boots. A JSON-typed script is skipped — it is data the parser never runs. Measured
 * from the emitted HTML rather than from the declared graph, because the graph is what a route
 * *says* it ships and this gate exists to catch the case where those two disagree.
 */
export async function measureDocumentJs(
  html: string,
  out: string,
  options: MeasureOptions = {},
): Promise<MeasuredJs> {
  let jsBytes = 0;
  let frameworkBytes = 0;
  let inlineBytes = 0;
  const entries: MeasuredEntry[] = [];
  // Deduped ONCE, across both readers below, and the unit is the FETCH: a browser downloads a URL
  // once however many times the document names it, so `budget.js` — a byte budget — counts it
  // once. Two instances of one island are two wrappers and one chunk; so are a `<script src>`
  // repeated by a page and its layout, and a src that is also an island entry. Only the island
  // half was deduped, so a document naming one script twice was charged twice and could fail a
  // budget it clears.
  //
  // EXECUTION is a different count and this is deliberately not it. A repeated classic
  // `<script src>` runs once per element (a module runs once per document, off the module map), so
  // the layout-plus-page case above really does execute twice — for zero extra bytes. That is a
  // CPU cost, and this gate is a bound on what the browser downloads and parses. An INLINE script
  // is not in this set for the same reason: two identical inline bodies are two copies of the
  // bytes in the document, so both are charged.
  const fetched = new Set<string>();
  const served = options.served ?? new Map<string, string>();
  // The runtime chunks this document's page boot makes unfetched: `awaitPageRuntime`'s rule, read
  // the way it reads it — a `<script src>` under the boot's path is in the document.
  const bootSupplied = carriesBoot(html, options.boot) ? (options.boot?.supplies ?? null) : null;
  const weigh = async (named: string): Promise<void> => {
    // Only a path inside the artifact can be weighed; a cross-origin script is not this build's.
    const url = artifactPath(named);
    if (url === undefined || fetched.has(url)) return;
    fetched.add(url);
    // A script the process serves and the artifact does not carry (the page boot) is weighed from
    // the bytes the build holds; everything else from the file the artifact will serve.
    const held = served.get(url);
    const file = Bun.file(join(out, url.slice(1)));
    const exists = held !== undefined || (await file.exists());
    const bytes = held === undefined ? (exists ? file.size : 0) : Buffer.byteLength(held, 'utf8');
    // Counted and set aside, not skipped: the bytes are real and a reader is owed the number.
    // Kept out of `entries` as well as out of `jsBytes`, because `entries` is what a finding reads
    // to name the heaviest import — and on a fresh scaffold every route's `heaviestChain` was
    // `/x-sw-register.js`, a file the author cannot edit, delete or move.
    if (FRAMEWORK_SCRIPTS.has(url)) {
      frameworkBytes += bytes;
      return;
    }
    entries.push({ url, bytes });
    jsBytes += bytes;
    // And every file THAT one loads: an island entry imports its shared chunks (`island-link.ts`),
    // and each is a fetch the browser makes before the island is whole. Through `weigh`, so a chunk
    // two islands share is charged once and a cycle ends at the first repeat.
    if (exists) {
      for (const next of loadedBy(url, held ?? (await file.text()))) {
        if (bootSupplied?.has(next) !== true) await weigh(next);
      }
    }
  };

  for (const match of html.matchAll(SCRIPT_TAG)) {
    const attrs = match.groups?.['attrs'] ?? '';
    if (carriesJson(attrs)) continue;
    const src = SRC_ATTR.exec(attrs)?.groups?.['src'];
    if (src === undefined) {
      const body = match.groups?.['body'] ?? '';
      const bytes = Buffer.byteLength(body, 'utf8');
      if (FRAMEWORK_INLINE_SCRIPTS.has(body)) {
        frameworkBytes += bytes;
      } else {
        jsBytes += bytes;
        inlineBytes += bytes;
      }
      continue;
    }
    await weigh(src);
  }
  for (const match of html.matchAll(ENTRY_ATTR)) {
    const url = match.groups?.['url'];
    if (url === undefined) continue;
    await weigh(url);
  }
  // Charged even when the boot supplies it: the boot rule says an island never FETCHES the runtime
  // chunk, and a preload of it is a fetch. What the preloaded file loads follows the rule in `weigh`.
  for (const match of html.matchAll(MODULEPRELOAD_TAG)) {
    const href = HREF_ATTR.exec(match[0])?.groups?.['href'];
    if (href !== undefined) await weigh(href);
  }
  return {
    jsBytes,
    frameworkBytes,
    inlineBytes,
    entries,
    scriptRequests: fetched.size,
    styleRequests: stylesheetRequests(html),
  };
}
