// A fresh scaffold is silent under its own rules: no shipped guard reports a line `x new` wrote, a
// report-only one included, and the committed dev environment satisfies the floors the framework
// warns about. A new app whose first page load and first gate each print a warning teaches its
// author that warnings are noise.

import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
// why: Bun ships no temp-directory API; `mkdtemp`/`rm` own a throwaway root's lifetime.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { clientScopeId, userActor } from '@ultimat3/core';
import { type NewAppOptions, planNewApp } from '../cmd-new';
import { guardReport } from '../guards';
import { NEW_SHAPES } from '../new-shapes';
import { parseDotenvValues } from '../test-dotenv';
import { linkUi } from './shipped-guard-fixture';

// Every shipped guard over a whole scaffold, some of them compiling its stylesheets.
setDefaultTimeout(60_000);

const variants: readonly (readonly [string, Omit<NewAppOptions, 'name'>])[] = [
  ['x new', { example: true }],
  ['x new --no-example', { example: false }],
  ...NEW_SHAPES.map((shape) => [`x new --shape ${shape}`, { example: true, shape }] as const),
];

describe('unit · a fresh scaffold trips none of its own warnings', () => {
  let dir = '';
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'x-own-warnings-'));
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  test.each(variants)(
    '%s: no shipped guard reports a line, failing or report-only',
    async (label, options) => {
      const root = join(dir, label.replaceAll(/\W+/g, '-'));
      for (const file of planNewApp({ name: 'shop', ...options })) {
        await Bun.write(join(root, file.path), file.contents);
      }
      await linkUi(root);
      const report = await guardReport(root);
      const lines = [...report.findings, ...report.warnings].map((one) => `${one.code} ${one.at}`);
      expect(lines).toEqual([]);
    },
  );

  // `clientScopeId` falls back to a per-process key and warns below its floor, so with a short
  // secret the first page load of a new app logged a warning whose fix was an `export`.
  test('.env.development holds a SESSION_SECRET the framework reads as one', () => {
    const file = planNewApp({ name: 'shop', example: true }).find(
      (one) => one.path === '.env.development',
    );
    const secret = parseDotenvValues(String(file?.contents)).get('SESSION_SECRET');
    const actor = userActor({ id: 'ada' });
    const scopeUnder = (env: Record<string, string | undefined>) => clientScopeId(actor, { env });
    // Below core's floor both fall back to the one per-process key, and answer the same id.
    expect(scopeUnder({ SESSION_SECRET: secret })).not.toBe(scopeUnder({}));
    // Committed, so it says what it is to whoever finds it in a deployed environment.
    expect(secret).toContain('dev-only-not-a-real-secret');
  });
});
