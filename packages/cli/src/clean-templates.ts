// `x clean`'s test-database templates: those on the running test Postgres that nobody is using
// (#1886). Which database is a template of ours is `@ultimat3/testing`'s to prove, never judged here.

import { join } from 'node:path'; // why: Bun ships no path-join primitive.
import { renderThrowable } from '@ultimat3/core';
import { dropTestTemplates } from '@ultimat3/testing/template-sweep';
import { msg } from './messages';
import type { JsonValue } from './output';
import { TEST_ENV_PATH } from './templates/scaffold-test-services';
import { parseDotenvValues } from './test-dotenv';
import { TEST_DATABASE_KEY } from './verify-services';

export interface TemplatesCleanup {
  /** The templates dropped (or, dry, that would be). */
  readonly databases: readonly string[];
  /** Where it looked, what it left and why; absent with no server named. */
  readonly data?: JsonValue;
  readonly lines: readonly string[];
}

/** The caller's own server, else the one the app's test stack answers at: the gate's order. */
async function testServer(
  root: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<{ readonly url: string; readonly source: string } | undefined> {
  const ambient = env[TEST_DATABASE_KEY];
  if (ambient !== undefined) {
    return ambient.trim() === '' ? undefined : { url: ambient, source: TEST_DATABASE_KEY };
  }
  const file = Bun.file(join(root, TEST_ENV_PATH));
  if (!(await file.exists())) return undefined;
  const url = parseDotenvValues(await file.text()).get(TEST_DATABASE_KEY) ?? '';
  return url === '' ? undefined : { url, source: TEST_ENV_PATH };
}

/**
 * No test server is named. An acquire falls back to `DATABASE_URL` and leaves its templates there;
 * a clean-up does not open an app's own database unasked, so it says that it did not look.
 */
const notLooked = (env: Readonly<Record<string, string | undefined>>): TemplatesCleanup =>
  env[TEST_DATABASE_KEY] === undefined && (env['DATABASE_URL'] ?? '').trim() !== ''
    ? {
        databases: [],
        data: { skipped: 'DATABASE_URL' },
        lines: [msg('cli.clean.templates.skipped')],
      }
    : { databases: [], lines: [] };

export async function cleanTemplates(input: {
  readonly root: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly dryRun: boolean;
}): Promise<TemplatesCleanup> {
  const server = await testServer(input.root, input.env);
  if (server === undefined) return notLooked(input.env);
  try {
    const { dropped, recent, refused } = await dropTestTemplates(server.url, {
      dryRun: input.dryRun,
    });
    return {
      databases: dropped,
      data: {
        source: server.source,
        recent: [...recent],
        refused: refused.map((one) => ({ ...one })),
      },
      lines: [
        ...(recent.length === 0
          ? []
          : [msg('cli.clean.templates.recent', { names: recent.join(', ') })]),
        ...refused.map(({ name, cause }) => msg('cli.clean.templates.refused', { name, cause })),
      ],
    };
  } catch (error) {
    // A stack that is down holds no template: said, so "nothing to clean" is not read as a look.
    const cause = renderThrowable(error);
    const unanswered = { source: server.source, cause };
    return {
      databases: [],
      data: { source: server.source, unanswered: cause },
      lines: [msg('cli.clean.templates.unanswered', unanswered)],
    };
  }
}
