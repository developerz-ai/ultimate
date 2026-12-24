// `params.ticketId` in `app/tickets/[id]/page.tsx`: it typechecks (`params` is a record of strings,
// and `?? ''` hides the undefined), every request answers "not found", and nothing said why. The
// path of the file is the declaration, so the gate can say it. Never a guess: a read this cannot
// tie to the route's own `params` is not reported.

import { describe, expect, test } from 'bun:test';
// why: Bun ships no path joiner; the tracked apps are read off disk.
import { join } from 'node:path';
import { readAppSources } from './app-boundaries';
import { routeParamFindings, routeParamWarnings } from './app-boundaries-params';

const PAGE = 'apps/web/app/tickets/[id]/page.tsx';
const HEAD = "import { defineRoute } from '@ultimat3/render';\n";

const check = (source: string, path = PAGE) =>
  routeParamFindings([{ path, source: HEAD + source }]);
/** What was read, and on which line. */
const reads = async (source: string, path = PAGE) =>
  (await check(source, path)).map((one) => [one.at, /reads params\.(\w+)/.exec(one.cause)?.[1]]);

const route = (body: string): string => `export const config = defineRoute({\n${body}\n});\n`;

describe('a param the path does not have', () => {
  test('the finding names the line, what the path does have, and the edit', async () => {
    const [finding, ...rest] = await check(
      route("  load: async ({ params }) => ticket(params.ticketId ?? ''),"),
    );
    expect(rest).toEqual([]);
    expect(finding).toEqual({
      code: 'X_ROUTE_PARAM_UNKNOWN',
      cause: `${PAGE}:3 reads params.ticketId, and /tickets/:id has only id: it is undefined on every request`,
      fix: `edit ${PAGE}:3 — read params.id, or rename the directory [id] to [ticketId]; then: x verify --only boundaries`,
      docs: 'https://ultimate.developerz.ai/errors/X_ROUTE_PARAM_UNKNOWN/',
      at: `${PAGE}:3`,
    });
  });

  test.each([
    ['the context, not destructured', '  load: async (ctx) => ticket(ctx.params.ticketId),'],
    ['a string key', "  load: async ({ params }) => ticket(params['ticketId']),"],
    ['optional chaining', '  load: async ({ params }) => ticket(params?.ticketId),'],
    ['renamed', '  load: async ({ params: p }) => ticket(p.ticketId),'],
    [
      'destructured in the signature',
      '  load: async ({ params: { ticketId } }) => ticket(ticketId),',
    ],
    [
      'destructured in the body',
      '  load: async ({ params }) => { const { ticketId } = params; return ticketId; },',
    ],
    [
      'off the context in the body',
      '  load: async (ctx) => { const { params } = ctx; return params.ticketId; },',
    ],
    ['through a const', '  load: async (ctx) => { const p = ctx.params; return p.ticketId; },'],
    ['a method', '  async load({ params }) { return ticket(params.ticketId); },'],
    ['meta', "  meta: ({ params }) => ({ title: params.ticketId ?? '' }),"],
    ['inside a nested function', '  load: ({ params }) => retry(() => ticket(params.ticketId)),'],
  ])('%s', async (_, body) => {
    expect(await reads(route(body))).toEqual([[`${PAGE}:3`, 'ticketId']]);
  });

  test("the page component's own props", async () => {
    expect(
      await reads(
        'export function Page(props: P) {\n  return <p>{props.params.ticketId}</p>;\n}\n',
      ),
    ).toEqual([[`${PAGE}:3`, 'ticketId']]);
  });

  test('two wrong names are two findings, one name twice on a line is one', async () => {
    expect(await reads(route('  load: ({ params }) => [params.a, params.a, params.b],'))).toEqual([
      [`${PAGE}:3`, 'a'],
      [`${PAGE}:3`, 'b'],
    ]);
  });

  test('a path with no params is told where a query string is, or how to get one', async () => {
    const [finding] = await check(
      route('  load: ({ params }) => ticket(params.id),'),
      'apps/web/app/tickets/page.tsx',
    );
    expect(finding?.cause).toBe(
      'apps/web/app/tickets/page.tsx:3 reads params.id, and /tickets has no param: it is undefined on every request',
    );
    expect(finding?.fix).toBe(
      "edit apps/web/app/tickets/page.tsx:3 — a ?id= is new URL(url).searchParams.get('id'); a /tickets/:id is this page moved to apps/web/app/tickets/[id]/page.tsx; then: x verify --only boundaries",
    );
  });
});

describe('what is never reported', () => {
  test.each([
    ['the param itself', '  load: ({ params }) => ticket(params.id),'],
    ["a job's params", '  load: () => notify.enqueue({ params: { ticketId: 1 } }),'],
    [
      'a callback with params of its own',
      '  load: () => rows.map(({ params }) => params.ticketId),',
    ],
    [
      'a shadowing local',
      '  load: ({ params }) => ids(params.id).map((params) => params.ticketId),',
    ],
    [
      'a search',
      '  load: (ctx) => { const params = new URL(ctx.url).searchParams; return params.get("q"); },',
    ],
    ['an inherited member', '  load: ({ params }) => String(params.toString()),'],
    ['a computed key', '  load: ({ params }) => pick(params[name]),'],
    ['the whole record handed on', '  load: ({ params }) => ticket({ ...params }),'],
    [
      'a comment and a string',
      "  // params.ticketId\n  load: ({ params }) => ticket(params.id, 'params.ticketId'),",
    ],
  ])('%s', async (_, body) => {
    expect(await check(route(body))).toEqual([]);
  });

  test('a file that is no page, and a page that does not parse', async () => {
    const wrong = route('  load: ({ params }) => params.ticketId,');
    expect(await check(wrong, 'apps/web/app/tickets/[id]/service.ts')).toEqual([]);
    expect(await check(`${wrong}const x = ;`)).toEqual([]);
  });

  test("another function called defineRoute is not render's", async () => {
    const source = `const defineRoute = (x) => x;\n${route('  load: ({ params }) => params.ticketId,')}`;
    expect(await routeParamFindings([{ path: PAGE, source }])).toEqual([]);
  });

  test.each([
    ['apps/web/site/docs/[...path]/page.tsx', 'path'],
    ['apps/web/site/(marketing)/[slug]/page.tsx', 'slug'],
    ['apps/web/app/orgs/[orgId]/tickets/[id]/page.tsx', 'orgId'],
  ])('a catch-all, a group and two params: %s', async (path, name) => {
    expect(await check(route(`  load: ({ params }) => read(params.${name}),`), path)).toEqual([]);
  });

  test.each(['examples/dummy', 'dummy/social-media-clone', 'dummy/docs-site'])(
    'the tracked app %s',
    async (app) => {
      const files = await readAppSources(join(import.meta.dir, '../../..', app));
      expect(files.some((file) => /\[\w+\]\/page\.tsx$/.test(file.path))).toBe(true);
      expect(await routeParamFindings(files)).toEqual([]);
    },
  );
});

test('the gate line: code, cause and fix, as every warning is written', async () => {
  const source = HEAD + route('  load: ({ params }) => params.ticketId,');
  const [line, ...rest] = await routeParamWarnings([{ path: PAGE, source }]);
  expect(rest).toEqual([]);
  expect(line).toMatch(/^X_ROUTE_PARAM_UNKNOWN .+ — fix: edit .+$/);
});
