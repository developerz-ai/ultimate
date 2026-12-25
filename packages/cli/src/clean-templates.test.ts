// Which server `x clean` asks for test templates (#1886), and what it says when none answers. What
// it drops there is `clean-templates.live.test.ts`'s, on a real one.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun has no mkdtemp, no mkdir and no recursive remove.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import { cleanTemplates } from './clean-templates';
import { TEST_ENV_PATH } from './templates/scaffold-test-services';

/** Port 1 on loopback: nothing listens there, so each server here is one that does not answer. */
const down = (user: string): string => `postgres://${user}:hunter2@127.0.0.1:1/postgres`;

const root = mkdtempSync(join(tmpdir(), 'x-clean-templates-'));
mkdirSync(join(root, 'docker'));
writeFileSync(join(root, TEST_ENV_PATH), `# the stack\nTEST_DATABASE_URL=${down('stack')}\n`);
afterAll(() => rmSync(root, { recursive: true, force: true }));

const clean = (env: Readonly<Record<string, string | undefined>>, at = root) =>
  cleanTemplates({ root: at, env, dryRun: true });

describe('unit · x clean · the server its test templates are on', () => {
  test('is the shell’s, else the one the app’s own env file names', async () => {
    expect((await clean({ TEST_DATABASE_URL: down('mine') })).data).toMatchObject({
      source: 'TEST_DATABASE_URL',
    });
    expect((await clean({})).data).toMatchObject({ source: TEST_ENV_PATH });
  });

  test('is never the app’s own database: DATABASE_URL alone names no test server', async () => {
    const bare = join(root, 'docker');
    expect(await clean({}, bare)).toEqual({ databases: [], lines: [] });
    expect(await clean({ TEST_DATABASE_URL: '', DATABASE_URL: down('app') })).toEqual({
      databases: [],
      lines: [],
    });
  });

  test('says so when only DATABASE_URL is set: an acquire falls back to it and leaves templates there', async () => {
    const report = await clean({ DATABASE_URL: down('app') }, join(root, 'docker'));
    expect(report).toMatchObject({ databases: [], data: { skipped: 'DATABASE_URL' } });
    expect(report.lines[0]).toContain('TEST_DATABASE_URL="$DATABASE_URL" x clean');
  });

  test('that gives no answer is said, on a line and in the data, and never with its password', async () => {
    const report = await clean({});
    expect(report.databases).toEqual([]);
    expect(report.lines).toHaveLength(1);
    expect(report.lines[0]).toContain(TEST_ENV_PATH);
    expect(report.data).toMatchObject({ unanswered: expect.stringContaining('127.0.0.1:1') });
    expect(JSON.stringify(report)).not.toContain('hunter2');
    const unread = await clean({ TEST_DATABASE_URL: 'hunter2 is no url' });
    expect(unread.lines).toHaveLength(1);
    expect(JSON.stringify(unread)).not.toContain('hunter2');
  });
});
