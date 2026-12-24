// The replicator ensures its own publication: created FOR its entity tables when missing, extended
// by the tables it lacks when present, never shrunk — and refused with the paste-able statement
// when the connecting role may not do either. Driven by a scripted connection; the real-server
// half is `pg-replication.live.test.ts`.
import { describe, expect, test } from 'bun:test';
import { singleLine } from '@ultimat3/core';
import { ReplicationFailedError } from './errors';
import type { PgRows } from './pg-connection';
import { ensurePublication } from './pg-publication';
import { REPLICATION_EXPOSURE_DOC } from './pg-wire';

interface Script {
  /** `undefined` = no publication by that name. */
  readonly members?: readonly string[];
  /** A statement starting with this prefix answers a server error. */
  readonly refuse?: string;
  /** Tables the stream carries under an ancestor's name (`publish_via_partition_root`). */
  readonly remapped?: readonly string[];
  /** `publish_via_partition_root`, and what lies below a table the ALTER would add. */
  readonly viaRoot?: { readonly below: readonly string[] };
  /** The server's `server_version_num`. */
  readonly version?: string;
  /** Partitions below an entity that reach no WAL: `[name, 'u']` UNLOGGED, `[name, 'x']` foreign. */
  readonly unpublishable?: readonly (readonly [string, 'u' | 'x'])[];
}

const scripted = (script: Script) => {
  const sent: string[] = [];
  return {
    sent,
    query(sql: string): Promise<PgRows> {
      sent.push(sql);
      if (script.refuse !== undefined && sql.startsWith(script.refuse)) {
        return Promise.reject(
          new ReplicationFailedError({
            stage: 'query',
            detail: '42501 — must be owner of table posts',
            fix: 'x doctor --json',
          }),
        );
      }
      if (sql.includes('pg_publication_tables')) {
        return Promise.resolve([
          ...(script.members ?? []).map((name) => [name]),
          ...(script.remapped ?? []).map((name) => [name, 't']),
          ...(script.unpublishable ?? []).map(([name, kind]) => [name, kind]),
        ]);
      }
      // The create path's own question, asked before there is a members query to carry it.
      if (sql.includes('pg_partition_tree') && sql.includes("'u'")) {
        return Promise.resolve((script.unpublishable ?? []).map(([name, kind]) => [name, kind]));
      }
      if (sql.includes('pg_partition_tree')) {
        return Promise.resolve((script.viaRoot?.below ?? []).map((name) => [name]));
      }
      if (sql.includes('pg_publication')) {
        const root = script.viaRoot === undefined ? 'f' : 't';
        return Promise.resolve(
          script.members === undefined ? [] : [[script.version ?? '170000', root]],
        );
      }
      if (sql === 'SELECT current_user') return Promise.resolve([['app']]);
      return Promise.resolve([]);
    },
  };
};

const failure = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => expect.unreachable('ensurePublication resolved'),
    (error: unknown) => error,
  );

describe('ensurePublication', () => {
  test('a missing publication is created FOR every entity table, sorted, never FOR ALL TABLES', async () => {
    const connection = scripted({});
    const outcome = await ensurePublication(connection, 'x_changes', new Set(['users', 'posts']));
    expect(connection.sent).toContain('CREATE PUBLICATION x_changes FOR TABLE posts, users');
    expect(connection.sent.some((sql) => sql.includes('ALL TABLES'))).toBe(false);
    expect(outcome).toEqual({ created: true, added: ['posts', 'users'] });
  });

  test('a present publication gains only the entity tables it lacks', async () => {
    const connection = scripted({ members: ['posts', 'audit_log'] });
    const outcome = await ensurePublication(
      connection,
      'x_changes',
      new Set(['posts', 'users', 'comments']),
    );
    expect(connection.sent).toContain('ALTER PUBLICATION x_changes ADD TABLE comments, users');
    expect(connection.sent.some((sql) => sql.startsWith('CREATE PUBLICATION'))).toBe(false);
    expect(outcome).toEqual({ created: false, added: ['comments', 'users'] });
  });

  // An operator's own table in the publication is theirs; the replicator only ever adds.
  test('a complete publication is left alone — no ALTER, no DROP', async () => {
    const connection = scripted({ members: ['posts', 'audit_log'] });
    const outcome = await ensurePublication(connection, 'x_changes', new Set(['posts']));
    expect(connection.sent.some((sql) => /^(ALTER|DROP|CREATE)/.test(sql))).toBe(false);
    expect(outcome).toEqual({ created: false, added: [] });
  });

  test('a role that may not create it gets the refusal with the paste-able statement', async () => {
    const connection = scripted({ refuse: 'CREATE PUBLICATION' });
    const error = await failure(ensurePublication(connection, 'x_changes', new Set(['posts'])));
    expect(error).toBeInstanceOf(ReplicationFailedError);
    const refused = error as ReplicationFailedError;
    expect(refused.code).toBe('X_REPLICATION_FAILED');
    expect(refused.cause).toContain('no publication named "x_changes" exists');
    expect(refused.cause).toContain('must be owner of table posts');
    expect(refused.fix).toStartWith('CREATE PUBLICATION x_changes FOR TABLE posts;');
    expect(refused.fix).toContain('ALTER ROLE "app" WITH REPLICATION;');
    expect(refused.fix).toContain(REPLICATION_EXPOSURE_DOC);
  });

  test('a role that may not extend it gets the ALTER to run as the tables owner', async () => {
    const connection = scripted({ members: ['posts'], refuse: 'ALTER PUBLICATION' });
    const error = await failure(
      ensurePublication(connection, 'x_changes', new Set(['posts', 'users'])),
    );
    const refused = error as ReplicationFailedError;
    expect(refused.code).toBe('X_REPLICATION_FAILED');
    expect(refused.cause).toContain('lacks users');
    expect(refused.fix).toStartWith('ALTER PUBLICATION x_changes ADD TABLE users;');
  });

  // A dead socket is not a privilege question: dressing it as "run this CREATE as the owner"
  // would send an operator to fix grants that were never the problem.
  test('a failure that is not a server refusal propagates unchanged', async () => {
    const dead = new TypeError('socket is already closed');
    const connection = {
      query: (sql: string): Promise<PgRows> =>
        sql.startsWith('CREATE') ? Promise.reject(dead) : Promise.resolve([]),
    };
    const error = await failure(ensurePublication(connection, 'x_changes', new Set(['posts'])));
    expect(error).toBe(dead);
  });

  test('a name outside [a-z_][a-z0-9_]* never reaches a statement', async () => {
    const connection = scripted({});
    const error = await failure(
      ensurePublication(connection, 'x_changes', new Set(['posts; drop table users'])),
    );
    expect((error as { code?: string }).code).toBe('X_REPLICATION_FAILED');
    expect(connection.sent).toEqual([]);
  });

  // A partition whose writes reach no WAL is refused whatever the publication carries; the fix line
  // makes an UNLOGGED one logged, asks for a reviewed replacement of a foreign one, and shows a
  // control character in a name as an escape, so a line break never ends its `--` comment early.
  test.each([
    ['LF', '\n', '\\u000a'],
    ['CR', '\r', '\\u000d'],
    ['NEL', '\u0085', '\\u0085'],
    ['LINE SEPARATOR', '\u2028', '\\u2028'],
    ['PARAGRAPH SEPARATOR', '\u2029', '\\u2029'],
  ])(
    'an UNLOGGED and a foreign partition named with %s are refused, the fix runnable and one line of comment',
    async (_name, raw, escaped) => {
      const unlogged = `"p_2026${raw}x"`;
      const foreign = `"p_2027${raw}SELECT 1;--"`;
      const error = (await failure(
        ensurePublication(
          scripted({
            members: ['posts'],
            unpublishable: [
              [unlogged, 'u'],
              [foreign, 'x'],
            ],
          }),
          'x_changes',
          new Set(['posts']),
        ),
      )) as ReplicationFailedError;
      // The statement keeps the quoted identifier as Postgres spelled it, under only the one
      // single-line escape every error's fix carries: it is the table's name, not a display of it.
      expect(error.fix.startsWith(`ALTER TABLE ${singleLine(unlogged)} SET LOGGED; -- `)).toBe(
        true,
      );
      expect(error.fix).not.toContain('DROP FOREIGN');
      const comment = error.fix.slice(error.fix.indexOf(' -- '));
      expect(comment).not.toContain(raw);
      expect(comment).toContain(`"p_2027${escaped}SELECT 1;--"`);
      const text = (error as { cause?: string }).cause ?? '';
      expect(text).toContain(`UNLOGGED partitions ("p_2026${escaped}x")`);
      expect(text).toContain(`foreign-table partitions ("p_2027${escaped}SELECT 1;--")`);
      expect(text).not.toContain(raw);
    },
  );

  // A name holding a line break and one spelled with the six characters `\u000a` are two tables:
  // the operator must be able to tell which one to replace.
  test('a literal backslash in a name is shown escaped, never as a line break would be', async () => {
    const error = (await failure(
      ensurePublication(
        scripted({
          members: ['posts'],
          unpublishable: [
            ['"p_\n"', 'x'],
            ['"p_\\u000a"', 'x'],
          ],
        }),
        'x_changes',
        new Set(['posts']),
      ),
    )) as ReplicationFailedError;
    const text = (error as { cause?: string }).cause ?? '';
    expect(text).toContain('foreign-table partitions ("p_\\u000a", "p_\\\\u000a")');
  });

  test('a publication that does not exist yet is refused before the CREATE', async () => {
    const connection = scripted({ unpublishable: [['p_2026', 'u']] });
    const error = (await failure(
      ensurePublication(connection, 'x_changes', new Set(['posts'])),
    )) as ReplicationFailedError;
    expect(error.fix).toContain('ALTER TABLE p_2026 SET LOGGED;');
    expect(connection.sent.some((sql) => sql.startsWith('CREATE PUBLICATION'))).toBe(false);
  });
});

// Under `publish_via_partition_root` a partition's changes arrive under its ancestor's name: an
// entity over that partition would wait for changes that never come, so the boot refuses instead.
describe('a publication that publishes via the partition root', () => {
  const entities = new Set(['events', 'events_2026']);

  test('an entity it already sends under an ancestor is refused, with the setting to change', async () => {
    const connection = scripted({
      members: ['events'],
      remapped: ['events_2026'],
      viaRoot: { below: [] },
    });
    const refused = (await failure(
      ensurePublication(connection, 'x_changes', entities),
    )) as ReplicationFailedError;
    expect(refused.code).toBe('X_REPLICATION_FAILED');
    expect(refused.cause).toContain('so events_2026 reach the stream under an ancestor');
    expect(refused.fix).toStartWith(
      'ALTER PUBLICATION x_changes SET (publish_via_partition_root = false);',
    );
    expect(connection.sent.some((sql) => sql.startsWith('ALTER'))).toBe(false);
  });

  test('a parent whose ADD would rename an entity already in the stream is refused before the ALTER', async () => {
    const connection = scripted({
      members: ['events_2026'],
      viaRoot: { below: ['events_2026', 'events_2025'] },
    });
    const refused = (await failure(
      ensurePublication(connection, 'x_changes', entities),
    )) as ReplicationFailedError;
    expect(refused.cause).toContain('so events_2026 reach the stream');
    expect(refused.cause).not.toContain('events_2025');
    expect(connection.sent.some((sql) => sql.startsWith('ALTER'))).toBe(false);
  });

  test('a table with no entity below it is added as anywhere else', async () => {
    const connection = scripted({ members: ['posts'], viaRoot: { below: ['events_2026'] } });
    const outcome = await ensurePublication(connection, 'x_changes', new Set(['posts', 'events']));
    expect(connection.sent).toContain('ALTER PUBLICATION x_changes ADD TABLE events');
    expect(outcome).toEqual({ created: false, added: ['events'] });
  });

  // The catalog of schema scopes arrived in Postgres 15: read below it, the query itself fails.
  test.each([
    ['140011', false],
    ['150000', true],
  ])('server %s: a schema scope is read: %p', async (version, read) => {
    const connection = scripted({ members: ['posts'], version });
    await ensurePublication(connection, 'x_changes', new Set(['posts']));
    expect(connection.sent.some((sql) => sql.includes('pg_publication_namespace'))).toBe(read);
  });
});
