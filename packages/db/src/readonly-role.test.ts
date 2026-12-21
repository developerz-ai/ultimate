// Single responsibility: layer 1's DDL on a recording client — the statement count, every name
// quoted, and the lost races and the refusal `ensureReadOnlyRole` must answer without throwing.
// This is the layer Postgres itself enforces, so its effect on a real catalog is pinned beside it
// in `readonly-role-embedded.test.ts`.

import { beforeEach, describe, expect, test } from 'bun:test';
import type { DbClient } from './client';
import { dbUnavailable } from './errors';
import { type RecordingClient, recordingClient } from './fake';
import { ensureReadOnlyRole, grantReadOnlySql, READONLY_ROLE } from './readonly-role';

let client: RecordingClient;

beforeEach(() => {
  client = recordingClient();
});

// What the DDL DOES to a real catalog — the role, its grants, whose later tables it reads — is
// `readonly-role-embedded.test.ts` (issue #1781). What stays here needs no server: the statement
// count, the quoting of a name the catalog would accept either way, and the races and refusal one
// embedded session cannot produce.
describe('grantReadOnlySql', () => {
  test('returns the seven statements that create, grant and lock down the role', () => {
    // Five fixed statements plus one ALTER DEFAULT PRIVILEGES pair for the default creator.
    expect(grantReadOnlySql()).toHaveLength(7);
  });

  test('every named creator adds its own default-privileges pair', () => {
    expect(grantReadOnlySql({ creators: ['app_migrator', 'app_owner'] })).toHaveLength(9);
  });
});

describe('ensureReadOnlyRole', () => {
  test('a custom role/schema is quoted as an identifier everywhere it appears', async () => {
    await ensureReadOnlyRole(client, { role: 'my_role', schema: 'my_schema' });
    const all = client.texts.join(' | ');

    expect(all).toContain('"my_role"');
    expect(all).toContain('"my_schema"');
    // The DO block's existence check compares a string literal, not an identifier — the only
    // place the bare name may legitimately appear without double quotes.
    expect(all).toContain("'my_role'");
    expect(all.replaceAll('"my_role"', '').replaceAll("'my_role'", '')).not.toContain('my_role');
    expect(all.replaceAll('"my_schema"', '')).not.toContain('my_schema');
  });

  test('returns a custom role name on success', async () => {
    expect(await ensureReadOnlyRole(client, { role: 'custom_role' })).toBe('custom_role');
  });

  test('swallows a failure and returns null instead of throwing', async () => {
    const failing: DbClient = {
      query: async () => [],
      one: async () => null,
      execute: async () => {
        // What a managed Postgres actually produces here: the app user is not a role admin, and
        // `client.ts` maps every refused statement to X_DB_UNAVAILABLE before this layer sees it.
        throw dbUnavailable('statement failed: CREATE ROLE — permission denied to create role');
      },
    };

    const result = await ensureReadOnlyRole(failing);
    expect(result).toBeNull();
  });

  /** A client whose statement number `at` fails once with a driver error carrying `state`. */
  const racing = (at: number, state: string, message: string) => {
    const ran: string[] = [];
    let n = 0;
    const raced: DbClient = {
      query: async () => [],
      one: async () => null,
      execute: async (fragment) => {
        n += 1;
        if (n === at)
          throw Object.assign(new TypeError(message), { code: state, severity: 'ERROR' });
        ran.push(fragment.text);
        return 0;
      },
    };
    return { raced, ran };
  };

  test('a concurrent session creating the role first is a race lost, and the role is answered', async () => {
    const { raced, ran } = racing(1, '42710', 'role "ultimate_readonly" already exists');
    expect(await ensureReadOnlyRole(raced)).toBe(READONLY_ROLE);
    // The statements after the lost one still ran: the grants are this session's to make too.
    expect(ran).toHaveLength(grantReadOnlySql().length - 1);
  });

  test('a concurrent GRANT is "tuple concurrently updated": a race lost, not a refusal', async () => {
    const { raced } = racing(2, 'XX000', 'tuple concurrently updated');
    expect(await ensureReadOnlyRole(raced)).toBe(READONLY_ROLE);
    // Any other internal error is still a refusal.
    expect(await ensureReadOnlyRole(racing(2, 'XX000', 'cache lookup failed').raced)).toBeNull();
  });
});
