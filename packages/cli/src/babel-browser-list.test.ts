// `BABEL_ALONE`: a browser list that no Babel can read, in a child process, shows on any date that it
// is not asked for. On 2027-01-01 the data behind it turned six months old, and every build said so.

import { expect, test } from 'bun:test';

const PROBE = `
const { transformIslandTsx } = await import(${JSON.stringify(`${import.meta.dir}/solid-loader.ts`)});
const { routeParamFindings } = await import(${JSON.stringify(`${import.meta.dir}/app-boundaries-params.ts`)});
const { visitSolidSource } = await import(${JSON.stringify(`${import.meta.dir}/codemods/solid-2-source.ts`)});
const { parseSource } = await import(${JSON.stringify(`${import.meta.dir}/codemods/filtered-write-chain-ast.ts`)});
const island = await transformIslandTsx('export const A = () => <p />;', '/tmp/a.island.tsx').then(
  (code) => code.includes('<p>'),
  (error) => String(error),
);
const page = [
  "import { defineRoute } from '@ultimat3/render';",
  'export const config = defineRoute({ load: async ({ params }) => params.ticketId });',
].join('\\n');
const found = await routeParamFindings([{ path: 'apps/web/app/tickets/[id]/page.tsx', source: page }]);
const visited = await visitSolidSource(page, 'page.tsx', () => undefined);
const parsed = (await parseSource(page, 'page.tsx')) !== undefined;
console.log(JSON.stringify({ island, found: found.map((one) => one.code), visited, parsed }));
`;

test('no island, page or source under upgrade is read by the browser list of the app', async () => {
  const child = Bun.spawn(['bun', '-e', PROBE], {
    env: { ...Bun.env, BROWSERSLIST: 'no-such-browser 1' },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect({ exit: await child.exited, err: err.trim() }).toEqual({ exit: 0, err: '' });
  expect(JSON.parse(out.trim().split('\n').at(-1) ?? '{}')).toEqual({
    island: true,
    found: ['X_ROUTE_PARAM_UNKNOWN'],
    visited: true,
    parsed: true,
  });
});
