// What an island pays for this package's error titles (#1891): with a typed call, the titles of the
// codes a page constructs; without one, none. A refusal the server raised is rendered by the title
// in its answer. Built, run and read off the artifact on the Bun that ships, so a `sideEffects`
// change in `package.json` lands here. A server process still registers every one.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun ships no directory-removal API, and the fixture directory is this process's own.
import { rm } from 'node:fs/promises';
// why: Bun ships no path API; the entry is written INSIDE the package so `@ultimat3/action`
// resolves through the workspace exactly as an island's import does.
import { join } from 'node:path';
import { ACTION_ERROR_TITLES } from './error-titles';
import { ACTION_SERVER_ERROR_TITLES } from './error-titles-server';

/** Gitignored repo-wide; one directory per process so concurrent runs never delete each other. */
const FIXTURE_DIR = join(import.meta.dir, '..', '.tmp', `error-titles-${process.pid}`);

afterAll(async () => {
  await rm(FIXTURE_DIR, { recursive: true, force: true });
});

/** An island over the barrel: `body` is its source, and what it exports is read off the built chunk. */
async function island(
  name: string,
  body: string,
): Promise<{
  readonly code: string;
  readonly modules: readonly string[];
  readonly loaded: Readonly<Record<string, unknown>>;
}> {
  const entry = join(FIXTURE_DIR, `${name}.ts`);
  await Bun.write(entry, body);
  const built = await Bun.build({ entrypoints: [entry], target: 'browser', format: 'esm' });
  const output = built.outputs[0];
  if (!built.success || output === undefined) {
    return expect.unreachable(`${name} did not bundle: ${built.logs.map(String).join('; ')}`);
  }
  const code = await output.text();
  const chunk = join(FIXTURE_DIR, `${name}.chunk.js`);
  await Bun.write(chunk, code);
  const modules = code
    .split('\n')
    .filter((line) => line.startsWith('// ') && line.includes('packages/action/src/'))
    .map((line) => line.slice(line.indexOf('packages/action/src/') + 'packages/action/'.length));
  return { code, modules, loaded: await import(chunk) };
}

/** One typed call whose server refuses it, and what the page can tell of the refusal. */
const TYPED_CALL = `import { rpc } from '@ultimat3/action';
const refusal = {
  type: 'about:blank', status: 409, code: 'X_IDEMPOTENCY_CONFLICT',
  title: 'the server says it', detail: 'the key is taken', fix: 'x fix',
};
const client = rpc({
  baseUrl: 'http://app.test',
  fetch: async () => new Response(JSON.stringify(refusal), {
    status: 409, headers: { 'content-type': 'application/problem+json' },
  }),
});
export const refused = await client.saveName({ name: '' }).then(() => undefined, (error) => error);
`;

/** One typed call that a gateway answers in the app's place: no problem document to take a code from. */
const GATEWAY_ANSWER = `import { rpc } from '@ultimat3/action';
const client = rpc({
  baseUrl: 'http://app.test',
  fetch: async () => new Response('<h1>Bad Gateway</h1>', { status: 502 }),
});
export const refused = await client.saveName({ name: '' }).then(() => undefined, (error) => error);
`;

describe('an island over the action barrel', () => {
  test('with a typed call: the titles a page constructs, and no other', async () => {
    const { code, modules, loaded } = await island('typed-call', TYPED_CALL);
    for (const title of Object.values(ACTION_ERROR_TITLES)) expect(code).toContain(title);
    const carried = Object.entries(ACTION_SERVER_ERROR_TITLES).filter(([, title]) =>
      code.includes(title),
    );
    expect(carried).toEqual([]);
    expect(modules).toContain('src/errors-client.ts');
    expect(modules).not.toContain('src/errors.ts');
    // The server's own words, for a code this chunk has never heard of.
    expect(loaded['refused']).toMatchObject({
      name: 'RemoteActionError',
      code: 'X_IDEMPOTENCY_CONFLICT',
      title: 'the server says it',
      cause: 'the key is taken',
    });
  }, 60_000);

  // A code raised in the page has no server to bring its title. Read off the built chunk, so what
  // `client.ts` reaches is found wherever it is declared. A new one of ours belongs in
  // `error-titles.ts`; core's are titled from their names, by design (`@ultimat3/core/page`).
  test('the codes the typed client raises by itself: ours titled, the rest core`s', async () => {
    const { code, loaded } = await island('gateway-answer', GATEWAY_ANSWER);
    const raised = [...code.matchAll(/\bcode: "(X_[A-Z0-9_]+)"/g)].map((match) => match[1]);
    expect([...new Set(raised)].sort()).toEqual([
      'X_ABORTED',
      'X_ACTION_HTTP_PATH_INVALID',
      'X_CLIENT_RECORD_ENVELOPE_INVALID',
      'X_CLIENT_SCOPE_CHANGED',
      'X_CLIENT_TRANSPORT_FAILED',
      'X_CONTRACT_DRIFT',
      'X_ERROR_CODE_DUPLICATE',
    ]);
    // Spelled any other way, a constant or an argument, it is still in the chunk by name.
    const untitled = Object.keys(ACTION_SERVER_ERROR_TITLES).filter((name) => code.includes(name));
    expect(untitled).toEqual([]);
    expect(loaded['refused']).toMatchObject({ code: 'X_CLIENT_TRANSPORT_FAILED' });
  }, 60_000);

  test('with none: no title and no class at all', async () => {
    const { code, modules } = await island(
      'no-call',
      "import { inputSchemaName } from '@ultimat3/action';\nexport const held = inputSchemaName;\n",
    );
    expect(modules.filter((module) => module.startsWith('src/err'))).toEqual([]);
    const all = [
      ...Object.values(ACTION_ERROR_TITLES),
      ...Object.values(ACTION_SERVER_ERROR_TITLES),
    ];
    expect(all.filter((title) => code.includes(title))).toEqual([]);
  }, 60_000);
});

// In a process of its own: this one imports both tables, which registers them whatever the barrel does.
test('a server process that imports the package has every title registered, once', async () => {
  expect(
    Object.keys(ACTION_ERROR_TITLES).filter((code) => code in ACTION_SERVER_ERROR_TITLES),
  ).toEqual([]);
  const titles = { ...ACTION_ERROR_TITLES, ...ACTION_SERVER_ERROR_TITLES };
  const script = `import '@ultimat3/action';
import { describeErrorCode } from '@ultimat3/core';
const codes = ${JSON.stringify(Object.keys(titles))};
const titles = codes.map((code) => [code, describeErrorCode(code).title]);
await Bun.write(Bun.stdout, JSON.stringify(Object.fromEntries(titles)));`;
  const run = Bun.spawn([process.execPath, '-e', script], {
    cwd: import.meta.dir,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, err, exit] = await Promise.all([
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
    run.exited,
  ]);
  expect({ exit, err }).toEqual({ exit: 0, err: '' });
  expect(JSON.parse(out)).toEqual(titles);
}, 60_000);
