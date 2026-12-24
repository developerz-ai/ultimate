// Exporting and erasing a person on a trail of many: `actor_id = $1 or on_behalf_of_id = $1` reads
// both columns' indexes and never the table, for somebody who acted, somebody only acted for, and
// somebody the trail does not know, whichever way the server planned the statement. The plan is
// asserted, never a time. Skips unless `TEST_DATABASE_URL` is set.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { probeDatabaseName } from '@ultimat3/core';
import type { PostgresClient } from '@ultimat3/db';
import { postgresClient, raw } from '@ultimat3/db';
import { SQL_AUDIT_TABLE } from './audit-postgres';
import { auditSubjectTarget } from './audit-subject-target';

const url = Bun.env['TEST_DATABASE_URL'] ?? '';
const NAME = probeDatabaseName('x_audit_subject_probe');
const ROWS = 20_000;

/** 1,000 actors; one row in fifty was done by an agent for one of 100 people, four rows each. */
const SEED = `insert into x_audit (id, at, action, mutator, surface, outcome, replayed, actor_id,
    actor_kind, on_behalf_of_id, on_behalf_of_kind, request_id, trace_id, locale, tz, build_id, role)
  select gen_random_uuid(), now() - n * interval '1 minute', 'posts.edit', true, 'http', 'allowed',
         false, 'actor-' || n % 1000, 'user', case when n % 50 = 0 then 'person-' || n % 5000 end,
         case when n % 50 = 0 then 'user' end, 'r' || n, 't' || n, 'en', 'UTC', 'b', 'web'
    from generate_series(1, ${ROWS}) n`;

/** Every index a plan's text names, and `Seq Scan` where it reads the table. */
const readBy = (plan: string): readonly string[] =>
  [...new Set(plan.match(/x_audit_(?:actor_at|on_behalf_of)_idx|Seq Scan/g))].sort();

describe.skipIf(url === '')('live · postgres · a person on the audit trail', () => {
  let admin: PostgresClient;
  let client: PostgresClient;

  beforeAll(async () => {
    admin = postgresClient({ url, role: 'web', profile: { max: 1 } });
    await admin.execute(raw(`create database ${NAME}`));
    const own = new URL(url);
    own.pathname = `/${NAME}`;
    client = postgresClient({ url: own.href, role: 'web', profile: { max: 1 } });
    for (const statement of SQL_AUDIT_TABLE.split(';')) {
      if (statement.trim() !== '') await client.execute(raw(statement));
    }
    await client.execute(raw(SEED));
    await client.execute(raw('analyze x_audit'));
  });

  afterAll(async () => {
    await client.close();
    await admin.execute(raw(`drop database if exists ${NAME} with (force)`));
    await admin.close();
  });

  /** The statement as the target sends it, planned with its values and as a reused prepared one. */
  const plansOf = async (person: string, verb: 'export' | 'erase'): Promise<readonly string[]> => {
    const sent: { text: string; values: readonly unknown[] }[] = [];
    const target = auditSubjectTarget({
      executor: {
        query: async (text, values) => {
          sent.push({ text, values });
          return [];
        },
      },
    });
    const subject = { key: person, row: {} };
    await (verb === 'erase' ? target.erase(subject, 500) : target.exportPage(subject, null, 500));
    const [{ text, values } = expect.unreachable('the target sent no statement')] = sent;
    const plan = async (explain: string, bound: readonly unknown[]): Promise<string> =>
      (
        await client.query<Record<string, string>>({
          text: `explain ${explain}`,
          values: [...bound],
        })
      )
        .flatMap((row) => Object.values(row))
        .join('\n');
    const custom = await plan(text, values);
    await client.execute(raw('set plan_cache_mode = force_generic_plan'));
    const generic = await plan(text, values);
    await client.execute(raw('reset plan_cache_mode'));
    return [custom, generic];
  };

  for (const person of ['actor-7', 'person-50', 'nobody']) {
    for (const verb of ['export', 'erase'] as const) {
      test(`${verb} of ${person} reads both indexes, never the table`, async () => {
        for (const plan of await plansOf(person, verb)) {
          expect(readBy(plan)).toEqual(['x_audit_actor_at_idx', 'x_audit_on_behalf_of_idx']);
        }
      });
    }
  }
});
