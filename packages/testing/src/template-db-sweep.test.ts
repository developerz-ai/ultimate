// Which templates a sweep asks a server to take, in which order and how many (#1886), on a server
// this file plays. What Postgres itself refuses, or undoes, is the live suites' to ask.

import { describe, expect, test } from 'bun:test';
import type { SqlRunner } from './template-db';
import { claimTemplate, TEMPLATE_RECENT_MS } from './template-db-claim';
import { markText } from './template-db-fixture';
import { templateLock } from './template-db-lock';
import {
  DROPS_PER_ACQUIRE,
  dropTestTemplates,
  sweepFamily,
  TEMPLATE_IDLE_MS,
} from './template-db-sweep';

const NOW = Date.UTC(2026, 11, 25, 12);
const at = (ms: number): string => new Date(ms).toISOString().replace('.000', '');
const nth = (index: number): string => `shop_test_a${String(index)}b2c3d4`;
const oidOf = (name: string): string => String(16384 + Number.parseInt(name.at(-7) ?? '', 16));
const SERVER = '7723042202633117734';
const CURRENT = 'shop_test_c41d7e90';
const TAKEN = 'ultimate_dropped_template_';

interface Held {
  readonly name: string;
  readonly oid: string;
  readonly mark: string | null;
  readonly busy?: boolean;
  readonly half_dropped?: boolean;
}

const template = (name: string, idleMs: number, change: Partial<Held> = {}): Held => {
  const oid = change.oid ?? oidOf(name);
  const mark = markText({ name, oid, server: SERVER, used: at(NOW - idleMs) });
  return { name, oid, mark, ...change };
};

/** A server that knows its databases, its advisory locks and what it was told, in order. */
function server(
  held: readonly Held[],
  options: {
    /** Names another session holds the lock of. */
    readonly locked?: readonly string[];
    /** Names it refuses to rename: a session is on them. */
    readonly refuses?: readonly string[];
    /** Names that are gone when their turn comes: another sweep was first. */
    readonly gone?: readonly string[];
    /** It refuses the drop of these, or cuts it off, once they are taken: by oid. */
    readonly keeps?: readonly string[];
  } = {},
) {
  const rows = new Map(held.map((one) => [one.name, one]));
  const sent: string[] = [];
  const mine = new Set<string>();
  let closed = 0;
  const session: Required<SqlRunner> = {
    exec: async (statement) => {
      sent.push(statement);
      const unlocked = /pg_advisory_unlock\(hashtext\('([^']+)'\)/.exec(statement)?.[1];
      if (unlocked !== undefined) mine.delete(unlocked);
      const [, from, to] = /ALTER DATABASE "([^"]+)" RENAME TO "([^"]+)"/.exec(statement) ?? [];
      if (from !== undefined && to !== undefined) {
        expect(mine.has(from), `${from} taken without its lock`).toBe(true);
        if (options.refuses?.includes(from)) throw { message: `${from} is in use` };
        if (options.gone?.includes(from)) throw { errno: '3D000', message: 'does not exist' };
        const row = rows.get(from);
        rows.delete(from);
        if (row !== undefined) rows.set(to, { ...row, name: to });
      }
      const dropped = /^DROP DATABASE IF EXISTS "([^"]+)"$/.exec(statement)?.[1];
      if (dropped === undefined) return;
      if (options.keeps?.some((oid) => dropped === `${TAKEN}${oid}`)) {
        throw { message: 'canceling statement due to statement timeout' };
      }
      rows.delete(dropped);
    },
    query: async (statement) => {
      const tried = /pg_try_advisory_lock\(hashtext\('([^']+)'\)/.exec(statement)?.[1];
      if (tried !== undefined) {
        if (options.locked?.includes(tried)) return [{ held: false }];
        mine.add(tried);
        return [{ held: true }];
      }
      const one = /WHERE d.datname = '([^']+)'/.exec(statement)?.[1];
      return [...rows.values()]
        .filter((row) => one === undefined || row.name === one)
        .map((row) => ({ busy: false, ...row, server: SERVER, now: at(NOW) }));
    },
    close: async () => {
      closed += 1;
    },
  };
  return { session, sent, rows, mine, closes: () => closed };
}

const URL_OF_IT = 'postgres://shop@localhost/postgres';

/** A run's sweep on `session`, as an acquire of `current` makes it. */
const sweep = async (session: SqlRunner, current = CURRENT): Promise<void> =>
  sweepFamily(session, await templateLock(session, URL_OF_IT, () => session), current);

describe('unit · template-db · the sweep of a run', () => {
  test('takes at the limit, not a second before it, and never by FORCE', async () => {
    const { session, sent, rows, mine } = server([
      template(nth(1), TEMPLATE_IDLE_MS),
      template(nth(2), TEMPLATE_IDLE_MS - 1000),
      template(CURRENT, TEMPLATE_IDLE_MS * 9),
    ]);
    await sweep(session);
    expect([...rows.keys()]).toEqual([nth(2), CURRENT]);
    expect(sent.some((statement) => statement.includes('FORCE'))).toBe(false);
    expect(mine.size).toBe(0);
  });

  test('is bounded: a test’s own setup waits on it', async () => {
    const held = Array.from({ length: 9 }, (_, index) => template(nth(index), TEMPLATE_IDLE_MS));
    const { session, rows } = server(held);
    await sweep(session);
    expect(rows.size).toBe(9 - DROPS_PER_ACQUIRE);
  });

  test('passes one in use and one refused, and goes on to the others', async () => {
    const held = [1, 2, 3, 4].map((index) => template(nth(index), TEMPLATE_IDLE_MS));
    const { session, rows, mine } = server(held, {
      locked: [nth(1)],
      refuses: [nth(2)],
      gone: [nth(3)],
    });
    await sweep(session);
    expect([[...rows.keys()], mine.size]).toEqual([[nth(1), nth(2), nth(3)], 0]);
  });

  test('those that never go, however many, keep no other waiting', async () => {
    const stuck = ['901', '902', '903', '904', '905'];
    const { session, rows } = server(
      [
        ...stuck.map((oid) => template(`${TAKEN}${oid}`, TEMPLATE_IDLE_MS, { oid })),
        template(nth(1), TEMPLATE_IDLE_MS),
      ],
      { keeps: stuck },
    );
    await sweep(session);
    expect(rows.has(nth(1))).toBe(false);
    expect(rows.size).toBe(stuck.length);
  });

  test('a drop that is cut off leaves the template’s name free, and the next sweep finishes it', async () => {
    const held = [template(nth(1), TEMPLATE_IDLE_MS)];
    const { session, rows } = server(held, { keeps: [oidOf(nth(1))] });
    await sweep(session);
    const taken = `${TAKEN}${oidOf(nth(1))}`;
    expect([...rows.keys()]).toEqual([taken]);

    const later = server([template(taken, TEMPLATE_IDLE_MS, { oid: oidOf(nth(1)) })]);
    await sweep(later.session);
    expect(later.rows.size).toBe(0);
    expect(later.sent).toEqual([`DROP DATABASE IF EXISTS "${taken}"`]);
  });

  test('sets nothing on the connection: a pooler hands it to another app next', async () => {
    const { session, sent } = server([template(nth(1), TEMPLATE_IDLE_MS)]);
    await sweep(session);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.filter((statement) => /^\s*SET\b/i.test(statement))).toEqual([]);
    // The bound on a lock's wait is there, for its one statement.
    expect(sent.some((one) => one.includes("set_config(''lock_timeout'', ''1s'', true)"))).toBe(
      true,
    );
  });

  test('asks nothing for a name with no hash, nor of a connection that answers no rows', async () => {
    const { session, sent } = server([template(nth(1), TEMPLATE_IDLE_MS)]);
    await sweep(session, 'ultimate_test_template');
    await sweep({ exec: session.exec, close: session.close });
    expect(sent).toEqual([]);
  });
});

describe('unit · template-db · claiming the template of an acquire', () => {
  const found = () => Promise.resolve(false);
  const made = () => Promise.resolve(true);

  test('the first use in a while says so; the workers after it do not', async () => {
    const { session, sent } = server([
      template(nth(1), TEMPLATE_RECENT_MS),
      template(nth(2), TEMPLATE_RECENT_MS - 1000),
      template(nth(3), 0, { mark: null }),
    ]);
    expect(await claimTemplate(session, nth(1), found)).toBe(true);
    expect(await claimTemplate(session, nth(2), found)).toBe(false);
    expect(await claimTemplate(session, nth(3), made)).toBe(true);
    expect(sent.filter((one) => one.includes('COMMENT ON DATABASE'))).toHaveLength(3);
  });

  test('one found without a mark gets none, and a name a person may work in never does', async () => {
    const { session, sent } = server([template(nth(1), 0, { mark: null }), template('app_dev', 0)]);
    expect(await claimTemplate(session, nth(1), found)).toBe(false);
    expect(await claimTemplate(session, 'app_dev', made)).toBe(false);
    expect(await claimTemplate({ ...session, query: undefined } as never, nth(1), made)).toBe(
      false,
    );
    expect(sent).toEqual([]);
  });

  test('one half dropped is dropped and created again, and its mark never renewed', async () => {
    const { session, rows, sent } = server([template(nth(1), 0, { half_dropped: true })]);
    const create = async (): Promise<boolean> => {
      if (rows.has(nth(1))) return false;
      rows.set(nth(1), template(nth(1), 0, { oid: '99999', mark: null }));
      return true;
    };
    await claimTemplate(session, nth(1), create);
    expect(
      sent.filter((one) => one.includes('COMMENT')).map((one) => one.includes('99999')),
    ).toEqual([true]);
  });

  test('a server that takes no comment, or shows no catalog, costs the acquire nothing', async () => {
    const { session } = server([template(nth(1), 0)]);
    const refuse = () => Promise.reject({ code: '42501' });
    await claimTemplate({ ...session, exec: refuse }, nth(1), found);
    expect(await claimTemplate({ ...session, query: refuse }, nth(1), made)).toBe(false);
  });
});

describe('unit · template-db · dropTestTemplates', () => {
  const HOUR = 60 * 60 * 1000;

  test('drops every one nobody is on, of any app; one used minutes ago stays, and is named', async () => {
    const other = 'crm_test_3f9a1c2b';
    const { session, rows, closes } = server([
      template(nth(1), HOUR),
      template(other, TEMPLATE_IDLE_MS),
      template(nth(2), HOUR, { busy: true }),
      template(nth(3), HOUR, { mark: 'keep: the demo data' }),
      template(nth(4), TEMPLATE_RECENT_MS - 1000),
      // A clock that was hours ahead when it was written: no run is going on in the future.
      template(nth(5), -HOUR),
    ]);
    expect(await dropTestTemplates(URL_OF_IT, { connect: () => session })).toEqual({
      dropped: [nth(1), other, nth(5)],
      recent: [nth(4)],
      refused: [],
    });
    expect([...rows.keys()]).toEqual([nth(2), nth(3), nth(4)]);
    expect(closes()).toBe(1);
  });

  test('`dryRun` names the same ones and sends nothing but the look', async () => {
    const { session, sent, rows } = server([
      template(nth(1), HOUR),
      template(nth(2), HOUR, { busy: true }),
    ]);
    const report = await dropTestTemplates(URL_OF_IT, { dryRun: true, connect: () => session });
    expect(report).toEqual({ dropped: [nth(1)], recent: [], refused: [] });
    expect([rows.size, sent]).toEqual([2, []]);
  });

  test('a refusal is reported with its reason, one another x clean took is none, and the rest go', async () => {
    const held = [1, 2, 3].map((index) => template(nth(index), HOUR));
    const { session, closes } = server(held, { refuses: [nth(1)], gone: [nth(3)] });
    const report = await dropTestTemplates(URL_OF_IT, { connect: () => session });
    expect(report.dropped).toEqual([nth(2)]);
    expect(report.refused.map(({ name }) => name)).toEqual([nth(1)]);
    expect(report.refused[0]?.cause).toContain('is in use');
    expect(closes()).toBe(1);
  });

  test('a server that does not answer is said, never read as nothing to drop', async () => {
    const answer = await dropTestTemplates('postgres://shop@127.0.0.1:1/postgres').then(
      () => 'answered',
      () => 'no answer',
    );
    expect(answer).toBe('no answer');
  });
});
