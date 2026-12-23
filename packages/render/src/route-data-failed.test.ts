/**
 * A failing `load` is reported at the app's own line. The app is a module OUTSIDE this repository's
 * `packages/`: a frame in there is the framework's, which is the one thing this must step over.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun has no temp-directory API and no recursive remove.
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
// why: Bun exposes no tmpdir().
import { tmpdir } from 'node:os';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import type { UltimateError } from '@ultimat3/core';
import { defineRoute } from './route';
import { routeDataFor } from './route-data';
import { firstAppFrame, framesOf } from './route-data-failed';

const CTX = { params: { id: '7' }, url: 'http://localhost/posts/7' } as const;
const PAGE = 'apps/web/app/(board)/posts/[id]/load.ts';

let root = '';
/** A place in the fixture app as a message spells one: `/` on every platform, Windows included. */
const placeOf = (path: string): string => join(root, path).replaceAll('\\', '/');
let app: { load: () => never; later: () => Promise<never>; text: () => never; parsed: () => never };

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'x-route-frame-')));
  await Bun.write(
    join(root, 'apps/web/app/(board)/posts/service.ts'),
    "export function rowFor(): never {\n  throw new TypeError('row is undefined');\n}\n",
  );
  await Bun.write(
    join(root, 'node_modules/lib/index.ts'),
    'export const run = (fn: () => never) => fn();\nexport const fail = (): never => {\n  throw new RangeError("from a library");\n};\n',
  );
  await Bun.write(
    join(root, PAGE),
    [
      "import { fail } from '../../../../../../node_modules/lib/index';",
      "import { rowFor } from '../service';",
      '',
      'export const load = () => rowFor();',
      '',
      'export const later = async () => {',
      '  await Bun.sleep(1);',
      '  return fail();',
      '};',
      "export const text = () => { throw 'a bare string'; };",
      '',
    ].join('\n'),
  );
  app = (await import(join(root, PAGE))) as typeof app;
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

const failureOf = async (load: () => unknown): Promise<UltimateError> => {
  const config = defineRoute({
    render: 'ssr',
    offline: 'network-only',
    hydrate: 'never',
    load,
    meta: () => ({ title: 't' }),
  });
  return (await routeDataFor(config, CTX).catch((error: unknown) => error)) as UltimateError;
};

describe('X_ROUTE_LOAD_FAILED', () => {
  test('cause and fix name the file and line that threw, in the service the load called', async () => {
    const at = `${placeOf('apps/web/app/(board)/posts/service.ts')}:2`;
    const error = await failureOf(app.load);
    expect(error.code).toBe('X_ROUTE_LOAD_FAILED');
    expect(error.cause).toMatch(
      /^load\(\) threw while rendering \/posts\/7, at \S+:2:\d+: TypeError: row is undefined$/,
    );
    expect(error.cause).toContain(`at ${at}:`);
    expect(error.fix).toStartWith(`edit ${at} — `);
    expect(error.fix).toContain('/posts/7');
  });

  test('the stack is the original one, under the coded header', async () => {
    const error = await failureOf(app.load);
    const [header = '', first = ''] = (error.stack ?? '').split('\n');
    expect(header).toBe(`${error.name}: ${error.message}`);
    expect(first).toContain('rowFor');
  });

  test('a throw inside a package is reported at the app line that called it', async () => {
    const error = await failureOf(app.later);
    expect(error.cause).toContain(`${placeOf(PAGE)}:8:`);
    // The stack is the runtime's own text, so its separators are the platform's.
    expect(error.stack?.replaceAll('\\', '/')).toContain('node_modules/lib/index.ts');
  });

  test('a thrown value with no stack keeps the message that names the route', async () => {
    const error = await failureOf(app.text);
    expect(error.cause).toBe('load() threw while rendering /posts/7: "a bare string"');
    expect(error.fix).toStartWith('fix the load function for /posts/7');
  });
});

describe('firstAppFrame', () => {
  const at = (...lines: string[]) =>
    firstAppFrame({ name: 'E', message: 'm', stack: ['E: m', ...lines].join('\n') });

  test('a path under the working directory is relative to it, as an editor opens it', () => {
    expect(at(`    at load (${process.cwd()}/apps/web/site/page.tsx:5:3)`)).toEqual({
      file: 'apps/web/site/page.tsx',
      line: 5,
      column: 3,
    });
  });

  test('a route group and an async frame are read whole', () => {
    expect(at('    at async /srv/app/apps/web/site/(marketing)/page.tsx:5:3')?.file).toBe(
      '/srv/app/apps/web/site/(marketing)/page.tsx',
    );
    expect(at('    at load (/srv/app/apps/web/site/(m)/page.tsx:5:3)')?.file).toBe(
      '/srv/app/apps/web/site/(m)/page.tsx',
    );
  });

  test('packages, the framework and the runtime are stepped over; nothing left is undefined', () => {
    const skipped = [
      '    at fail (/srv/app/node_modules/pg/index.js:1:1)',
      `    at routeDataFor (${import.meta.dir}/route-data.ts:59:5)`,
      '    at asyncFunctionResume (native:1:11)',
      '    at processTicksAndRejections (unknown)',
    ];
    expect(at(...skipped)).toBeUndefined();
    expect(at(...skipped, '    at load (/srv/app/a.ts:9:2)')).toEqual({
      file: '/srv/app/a.ts',
      line: 9,
      column: 2,
    });
  });

  test('a value with no stack has no frames', () => {
    expect(framesOf('text')).toBe('');
    expect(firstAppFrame(undefined)).toBeUndefined();
  });
});
