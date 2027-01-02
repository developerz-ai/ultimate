// The documents the `client-navigation-*` suites navigate between, in the shape `runtime-render.ts`
// emits: the head tags with the router the CLI builds, a persisted shell, links and forms to press,
// islands, then the hydration runtime. The server that answers with them is `client-navigation-fixture.ts`.

import { expect } from 'bun:test';
// why: Bun has no file-URL-to-path API; the router's entry is located beside this file.
import { fileURLToPath } from 'node:url';
import type { IslandDirective } from '@ultimat3/render';
import {
  clientNavigationTags,
  emitIslandAttributes,
  emitIslandProps,
  hydrateRuntime,
  renderHead,
} from '@ultimat3/render';
import { buildNavigationScript } from '../src/worker-bundle';

const ENTRY = fileURLToPath(new URL('../../render/src/navigation-entry.ts', import.meta.url));
export const script =
  (await buildNavigationScript(process.cwd(), { entry: ENTRY })) ??
  expect.unreachable('the client router did not build');
export const BUILD = 'b1';
export const APP = 'web:app';

const islandMarkup = (name: string, hold = false): { html: string; directive: IslandDirective } => {
  const directive: IslandDirective = {
    islandId: `island-${name}`,
    strategy: 'idle',
    entry: '/island.js',
    props: { name },
    hold,
  };
  return {
    directive,
    html: `<div ${emitIslandAttributes(directive)}>${emitIslandProps(directive)}server:${name}</div>`,
  };
};

export interface Doc {
  readonly title: string;
  readonly path: string;
  readonly surface?: string;
  readonly head?: string;
  readonly body?: string;
  readonly islands?: readonly string[];
  readonly holdIslands?: boolean;
  /** `ultimate-scope`: the principal this document was rendered for. */
  readonly scope?: string;
  /** `false` for a `navigation: 'document'` page: `runtime-render.ts` names no router on it. */
  readonly router?: boolean;
}

/** The persisted shell: a nav whose current item carries `aria-current` and the class that styles it. */
const shell = (path: string, island: string): string =>
  `<aside data-x-persist="shell" id="kept"><nav>${['/a', '/b']
    .map((href) =>
      href === path
        ? `<a href="${href}" class="on" aria-current="page">${href}</a>`
        : `<a href="${href}">${href}</a>`,
    )
    .join('')}</nav>${island}</aside>`;

const LINKS = [
  ['to-a', '/a'],
  ['to-b', '/b'],
  ['to-site', '/site'],
  ['to-json', '/data.json'],
  ['to-missing', '/missing'],
  ['to-slow', '/slow'],
  ['to-eager', '/eager'],
  ['to-eager-ns', '/eager-ns'],
  ['to-flaky', '/flaky'],
  ['to-evidence', '/evidence'],
  ['to-download', '/download'],
  ['to-doc', '/doc'],
  ['to-boom', '/boom'],
]
  .map(([id, href]) => `<a id="${id}" href="${href}">${id}</a>`)
  .join(' ');

const FORMS =
  '<form id="search" action="/search"><input name="q" aria-label="Search" value="tutela"></form>' +
  '<form id="post" method="post" action="/submit"><input name="name" aria-label="Name" value="ada"></form>' +
  '<form id="export" method="post" action="/export"><input name="id" aria-label="Export id" value="7"></form>' +
  '<form id="pay" method="post" action="/pay"><input name="amount" aria-label="Amount" value="1"></form>' +
  '<form id="switch" method="post" action="/switch"><input name="to" aria-label="Switch to" value="member:2"></form>';

/** An app's own inline head script, admitted by hash like every inline script under the CSP. */
export const INLINE_HEAD = 'window.__inlineRan = (window.__inlineRan || 0) + 1;';

/** The document shape `runtime-render.ts` emits: head tags, then body, then the runtime. */
export const documentOf = (doc: Doc): string => {
  const kept = islandMarkup('shell');
  const islands = (doc.islands ?? []).map((name) => islandMarkup(name, doc.holdIslands));
  const nav =
    doc.router === false
      ? ''
      : renderHead(
          clientNavigationTags({
            surface: doc.surface ?? APP,
            buildId: BUILD,
            scriptUrl: script.url,
          }),
        );
  return (
    `<!doctype html><html lang="en"><head><title>${doc.title}</title>` +
    `<meta name="description" content="about ${doc.title}">${nav}${doc.head ?? ''}` +
    (doc.scope === undefined ? '' : `<meta name="ultimate-scope" content="${doc.scope}">`) +
    '</head><body>' +
    shell(doc.path, kept.html) +
    `<main><h1>${doc.title}</h1>${LINKS} <a id="to-hash" href="#below">hash</a>` +
    ` <a id="to-reload" href="/b" data-x-reload>reload</a>${FORMS}${doc.body ?? ''}` +
    `${islands.map((i) => i.html).join('')}<p id="below">below</p></main>` +
    hydrateRuntime([kept.directive, ...islands.map((i) => i.directive)]) +
    '</body></html>'
  );
};
