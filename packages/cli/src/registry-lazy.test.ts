// The registry answers the parser and `x help` from the declarations alone: no command BODY is
// evaluated until that command runs. Before, all 28 were imported to answer one, and `x --help`
// took ~1.2s. Proved in a child process: this one has loaded command modules through other tests.

import { expect, test } from 'bun:test';
import { evaluatedWith, moduleGraphOf } from './serve-graph-fixture';
import { HELP_CEILING } from './serve-graph-help-ceiling-fixture';

const PROBE = `
const bodies = () =>
  Object.keys(require.cache).filter((key) => /\\/cmd-[a-z0-9-]+\\.ts$/.test(key) && !/-spec\\.ts$/.test(key)
    && !/\\/cmd-(help|planned)\\.ts$/.test(key));
const registry = await import(${JSON.stringify(`${import.meta.dir}/registry.ts`)});
const before = bodies();
const spec = registry.commandFor('routes')?.spec.name;
const { listErrorCodes } = await import('@ultimat3/core');
const registered = listErrorCodes().some((entry) => entry.code === 'X_CLI_BAD_FLAG');
console.log(JSON.stringify({ before, spec, commands: registry.SPECS.length, registered }));
`;

test('importing the registry evaluates no command body, and every spec is there', async () => {
  // From this package's directory, so `@ultimat3/core` resolves to the instance the registry used.
  const child = Bun.spawn(['bun', '-e', PROBE], {
    cwd: import.meta.dir,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const out = await new Response(child.stdout).text();
  expect(await child.exited).toBe(0);
  const answer = JSON.parse(out.trim().split('\n').at(-1) ?? '{}') as {
    before?: readonly string[];
    spec?: string;
    commands?: number;
    registered?: boolean;
  };
  expect(answer.before).toEqual([]);
  expect(answer.spec).toBe('routes');
  expect(answer.commands).toBeGreaterThan(28);
  // Laziness must not cost the CLI its own codes: no body registers them any more, so the
  // registry does (every CLI code read as X_ERROR_CODE_UNREGISTERED in the gate when it did not).
  expect(answer.registered).toBe(true);
});

// A spec that reads one constant out of a body-side module loads everything behind it, with no command
// body in sight: `x env`'s, `x secrets`' and `x db`'s did, and `x --help` evaluated auth, entity, db,
// http, action and storage. Every command starts through this graph, so every command paid it.
test('`x --help` evaluates the parser, the specs and core — no other package — under its pin', async () => {
  const inputs = await moduleGraphOf('bin.ts');
  const entry = Object.keys(inputs).find((path) => path.endsWith('packages/cli/src/bin.ts')) ?? '';
  const evaluated = evaluatedWith(inputs, [entry]);
  // Non-vacuity: a build that lost the entry, or its edges, would pass both assertions below.
  expect(evaluated.some((path) => path.endsWith('packages/cli/src/cmd-db-spec.ts'))).toBe(true);
  const ours = /packages\/(?:cli|core|schema|testing)\/src\//;
  expect(evaluated.filter((path) => !ours.test(path)).slice(0, 5)).toEqual([]);
  expect(evaluated.length).toBeLessThanOrEqual(HELP_CEILING);
}, 60_000);

// Each of these signals, or waits beside, another process: `x heavy run` stays resident for as long as
// the command it holds a place for. One import of a testing helper loaded 2,000 modules, 90 MB, first.
test.each(['cmd-heavy.ts', 'cmd-stop.ts', 'cmd-retire.ts'])(
  '%s loads core, schema and time, and no other package',
  async (file) => {
    const inputs = await moduleGraphOf(file);
    const entry = Object.keys(inputs).find((path) => path.endsWith(`packages/cli/src/${file}`));
    const evaluated = evaluatedWith(inputs, [entry ?? '']);
    expect(evaluated.some((path) => path.endsWith('packages/core/src/errors.ts'))).toBe(true);
    const ours = /packages\/(?:cli|core|schema|time)\/src\//;
    expect(evaluated.filter((path) => !ours.test(path)).slice(0, 5)).toEqual([]);
  },
  60_000,
);

// The other half of laziness: every row's loader reaches a body, and the body declares the SAME
// spec object the parser answered from — so a command cannot parse one shape and run another.
test('every lazy row loads its body, and the body carries the spec the registry answered with', async () => {
  const { LAZY_COMMANDS } = await import('./registry');
  for (const row of LAZY_COMMANDS) {
    const body = await row.load();
    expect([row.spec.name, body.spec === row.spec]).toEqual([row.spec.name, true]);
  }
});
