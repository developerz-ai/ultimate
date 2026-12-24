// The server behind `client-navigation-submit.e2e.test.ts`: one page with a form a person types in,
// and an action behind every way a submission can end — landed, refused, signed out, a page that
// says the server broke, a download, the network gone. Served by `@ultimat3/http`'s REAL pipeline with
// the client router as the CLI builds it. `writes` is what the actions stored: the claim of the
// whole suite is one intent, one line.

import { expect } from 'bun:test';
// why: Bun has no file-URL-to-path API; the router's entry is located beside this file.
import { fileURLToPath } from 'node:url';
import { CLIENT_NAVIGATION_REFUSED_HEADER } from '@ultimat3/core';
import type { Route, UltimateRequest } from '@ultimat3/http';
import { defineHttpConfig, httpServer, redirect } from '@ultimat3/http';
import { clientNavigationTags, modalRouteList, renderHead } from '@ultimat3/render';
import { buildNavigationScript } from '../src/worker-bundle';

const ENTRY = fileURLToPath(new URL('../../render/src/navigation-entry.ts', import.meta.url));
const script = await buildNavigationScript(process.cwd(), { entry: ENTRY });
if (script === undefined) expect.unreachable('the client router did not build');
const SURFACE = 'web:app';

/** What the actions stored, as `<action> <intent> <body>`. */
export const writes: string[] = [];
let gate: Promise<void> | undefined;
const waiting = new Set<() => void>();

/** Resolves once `count` writes are stored: the request REACHED the action, with no sleep for it. */
export const stored = (count: number): Promise<void> =>
  new Promise((resolve) => {
    const look = (): void => {
      if (writes.length < count) return;
      waiting.delete(look);
      resolve();
    };
    waiting.add(look);
    look();
  });

/** Who is signed in, and the rows `/edit?id=` shows; a colleague is a test that writes here. */
export const state = {
  member: 'member:1',
  rows: {} as Record<string, { name: string; status: string; version: number }>,
};

/** A new test: nothing stored, and no gate a failed one left closed. */
export function reset(): void {
  gate = undefined;
  writes.length = 0;
  state.member = 'member:1';
  state.rows = {
    1: { name: 'Ada', status: 'open', version: 1 },
    2: { name: 'Bob', status: 'open', version: 1 },
  };
}
reset();

/** Every write after this one is stored at once and ANSWERED only when the release is called. */
export function holdAnswers(): () => void {
  let open = (): void => undefined;
  gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  return () => {
    gate = undefined;
    open();
  };
}

const html = (body: string, status = 200): Response =>
  new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8' } });

/** `/note` opens over the page it is linked from; every other page is a page. */
const MODALS = {
  routes: modalRouteList([
    { path: '/compose', modal: false },
    { path: '/note', modal: true },
  ]),
  close: 'Close',
  loading: 'Loading',
};
const head = (modal: boolean): string =>
  renderHead(
    clientNavigationTags({
      surface: SURFACE,
      buildId: 's1',
      scriptUrl: script.url,
      unsent: 'Not sent.',
      modal,
      modals: MODALS,
    }),
  );
const document = (title: string, body: string, scope = state.member, modal = false): string =>
  `<!doctype html><html lang="en"><head><title>${title}</title>${head(modal)}` +
  `<meta name="ultimate-scope" content="${scope}"></head><body><main><h1>${title}</h1>${body}</main></body></html>`;

/** One form per ending; `via` is what the form declares beside its action. */
const form = (id: string, action: string, via = ''): string =>
  `<form id="${id}" method="post" action="${action}" ${via}>` +
  '<input type="hidden" name="thread" value="7">' +
  '<input name="title" aria-label="Title" value="from the server">' +
  '<textarea name="body" aria-label="Body"></textarea>' +
  '<input type="password" name="secret" aria-label="Secret">' +
  '<input type="checkbox" name="urgent" aria-label="Urgent">' +
  '<select name="to" aria-label="To"><option>all</option><option>some</option></select>' +
  '<button name="intent" value="save">Save</button>' +
  '<button name="intent" value="publish">Publish</button></form>';

const COMPOSE =
  form('send', '/api/send') +
  form('refused', '/api/refused') +
  form('expired', '/api/expired') +
  form('broken', '/api/broken') +
  form('native', '/api/send', 'data-x-reload') +
  form('file', '/api/file', 'data-x-reload') +
  '<a id="away" href="/away">away</a><a id="to-note" href="/note">note</a>';

/** `/edit?id=`: the row in the query and in a hidden field, its version beside it. */
const edit = (id: string): string => {
  const row = state.rows[id];
  if (row === undefined) return '<p>gone</p>';
  const options = ['open', 'closed'].map(
    (one) => `<option${one === row.status ? ' selected' : ''}>${one}</option>`,
  );
  return (
    `<form id="edit" method="post" action="/api/save"><input type="hidden" name="id" value="${id}">` +
    `<input type="hidden" name="version" value="${String(row.version)}">` +
    `<input name="name" aria-label="Name" value="${row.name}">` +
    `<select name="status" aria-label="Status">${options.join('')}</select><button>Save</button></form>` +
    '<a id="other" href="/edit?id=2">2</a>'
  );
};
const save = async (request: UltimateRequest): Promise<Response> => {
  const fields = await request.raw.formData();
  const id = String(fields.get('id'));
  const row = state.rows[id];
  if (row === undefined || String(row.version) !== fields.get('version')) {
    const response = redirect(`/edit?id=${id}`, 303);
    response.headers.set(CLIENT_NAVIGATION_REFUSED_HEADER, '1');
    return response;
  }
  row.name = String(fields.get('name'));
  row.status = String(fields.get('status'));
  row.version += 1;
  writes.push(`${id} ${row.name} ${row.status}`);
  return redirect('/compose?sent=1', 303);
};

const page = (
  path: string,
  answer: (request: UltimateRequest) => Response,
  navigable = true,
): Route => ({
  method: 'GET',
  path,
  meta: {
    name: path,
    auth: 'public',
    ...(navigable ? { navigation: { surface: SURFACE, prefetch: false } } : {}),
  },
  handler: (request) => answer(request),
});

const action = (path: string, answer: () => Response): Route => ({
  method: 'POST',
  path,
  meta: { name: path, auth: 'public' },
  handler: async (request) => {
    const fields = await request.raw.formData();
    writes.push(`${path} ${String(fields.get('intent'))} ${String(fields.get('body'))}`);
    for (const look of [...waiting]) look();
    await gate;
    return answer();
  },
});

const refused = (): Response => {
  const response = redirect('/compose?x_answer=abc', 303);
  response.headers.set(CLIENT_NAVIGATION_REFUSED_HEADER, '1');
  return response;
};

const pipeline = httpServer({
  role: 'web',
  config: defineHttpConfig({
    dev: false,
    buildId: 's1',
    signInPath: '/signin',
    rateLimit: { enabled: false },
    security: { csp: { reportUri: null, reportOnly: true } },
  }),
  routes: [
    {
      method: 'GET',
      path: script.url,
      meta: { name: 'router', auth: 'public' },
      handler: () => new Response(script.code, { headers: { 'content-type': 'text/javascript' } }),
    },
    page('/compose', () => html(document('Compose', COMPOSE))),
    page('/note', () =>
      html(
        document(
          'Note',
          `${form('note', '/api/send')}<a id="cancel" href="/compose">Cancel</a>`,
          state.member,
          true,
        ),
      ),
    ),
    page('/away', () => html(document('Away', '<a id="back" href="/compose">back</a>'))),
    // The sign-in page is nobody's document (`''`): the browser loads it, never the router.
    page('/signin', () => html(document('Sign in', '', ''))),
    action('/api/send', () => redirect('/compose?sent=1', 303)),
    action('/api/refused', refused),
    // Nobody is signed in to this pipeline: the framework's own wall answers.
    {
      method: 'POST',
      path: '/api/expired',
      meta: { name: 'expired', auth: 'required' },
      handler: () => redirect('/compose', 303),
    },
    { method: 'POST', path: '/api/save', meta: { name: 'save', auth: 'public' }, handler: save },
    page('/edit', (request) =>
      html(document('Edit', edit(new URL(request.raw.url).searchParams.get('id') ?? ''))),
    ),
    action('/api/broken', () => html(document('Broken', '<p>broke</p>'), 500)),
    action(
      '/api/file',
      () =>
        new Response('x', { headers: { 'content-disposition': 'attachment; filename="a.txt"' } }),
    ),
  ],
});
const server = Bun.serve({ port: 0, fetch: (request) => pipeline.fetch(request) });
server.unref();
export const base = `http://localhost:${String(server.port)}`;
