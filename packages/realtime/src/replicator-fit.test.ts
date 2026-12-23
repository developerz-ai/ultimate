// A change too big for the bus, pure: what is left out, what an older node makes of it, what is read
// again because of it — and that a bus which names no limit still cannot be stopped by one row. The
// same thing over a real slot and a real server: `replicator-oversized.live.test.ts`.

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { logger, userActor } from '@ultimat3/core';
import { entity, entityForTable, text as textColumn } from '@ultimat3/entity';
import { t } from '@ultimat3/schema';
import { RingChangeBuffer } from './change-buffer';
import type { ChangeEvent } from './changefeed';
import type { Channel } from './channel-decl';
import { routable } from './channel-records';
import { topic } from './channel-ref';
import { InProcessTransport } from './fanout';
import { LiveQueryRegistry } from './live-query';
import { encodeEnvelope, parseEnvelope, SeqGapDetector } from './replicator-envelope';
import { bareEnvelope, fitEnvelope, forgetOversized } from './replicator-fit';
import { change, rig, turns } from './replicator-rig-fixture';
import { SyncSocket } from './socket';

const LIMIT = 1_000;
const doc = (over: Partial<ChangeEvent> = {}): ChangeEvent => ({
  table: 'docs',
  op: 'update',
  before: null,
  after: { id: 'd1', orgId: 'acme', title: 'plan', body: 'x'.repeat(5_000), note: 'y'.repeat(300) },
  lsn: '02',
  txid: '1',
  orgId: 'acme',
  at: 0,
  write: null,
  ...over,
});
const stamp = { seq: 2, producer: 'p' };

let warn: ReturnType<typeof spyOn<typeof logger, 'warn'>>;
beforeEach(() => {
  forgetOversized();
  warn = spyOn(logger, 'warn').mockImplementation(() => undefined);
});
afterEach(() => warn.mockRestore());

describe('what goes out', () => {
  test('a change that fits is the envelope it always was, byte for byte', () => {
    const small = doc({ after: { id: 'd1' } });
    expect(fitEnvelope(small, stamp, LIMIT)).toBe(encodeEnvelope(small, 2, 'p'));
    expect(fitEnvelope(doc(), stamp, undefined)).toBe(encodeEnvelope(doc(), 2, 'p'));
  });

  test('only what does not fit is left out, in both images, and named', () => {
    const before = { id: 'd1', orgId: 'acme', title: 'old', body: 'z'.repeat(4_000), note: '' };
    const text = fitEnvelope(doc({ before }), stamp, LIMIT);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(LIMIT);
    const read = parseEnvelope(text);
    expect(read?.change).toMatchObject({ omitted: ['body'], oversized: true, orgId: 'acme' });
    expect(Object.keys(read?.change.after ?? {})).toEqual(['id', 'orgId', 'title', 'note']);
    expect(read?.change.before).toEqual({
      id: 'd1',
      orgId: 'acme',
      title: 'old',
      note: '',
    } as never);
  });

  test('a document saved again and again is one line, which holds no value of it', () => {
    for (let save = 0; save < 5; save += 1) fitEnvelope(doc(), stamp, LIMIT);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('xxx');
  });

  test('a node that predates it drops it, and the next change shows it the hole', () => {
    // What 33.1 reads off a payload: the table, at the top.
    const old = JSON.parse(fitEnvelope(doc(), stamp, LIMIT)) as { table?: unknown };
    expect(old.table).toBeUndefined();
    const gaps = new SeqGapDetector();
    const at = (seq: number) => ({ change: doc(), seq, producer: 'p' });
    expect([gaps.observe(at(1)), gaps.observe(at(3))]).toEqual([false, true]);
  });
});

describe('what is read again', () => {
  const fitted = () => fitEnvelope(doc(), stamp, LIMIT);
  const page = async (orgId: string, table = 'docs', sent = fitted()) => {
    let reads = 0;
    const registry = new LiveQueryRegistry({ source: new RingChangeBuffer() }).register({
      name: 'titles',
      entities: [table],
      columns: ['id', 'title'],
      snapshot: async () => {
        reads += 1;
        return { rows: [{ id: 'd1' }], lsn: '01' };
      },
      visible: () => true,
      matcher: () => ({ entities: [table], match: () => ({ patches: [], refill: false }) }),
    });
    const socket = new SyncSocket({
      ws: {
        send: (raw) => raw.length,
        close: () => undefined,
        subscribe: () => undefined,
        unsubscribe: () => undefined,
        getBufferedAmount: () => 0,
      },
      clientBuildId: 'b',
      serverBuildId: 'b',
      actor: userActor({ id: 'ada', orgId }),
    });
    await registry.subscribe({ socket, name: 'titles', input: {}, sid: 's1' });
    const before = reads;
    await registry.deliver(parseEnvelope(sent)?.change ?? doc());
    return reads - before;
  };

  test('the tenant’s own window is, and another tenant’s is left alone', async () => {
    expect([await page('acme'), await page('globex')]).toEqual([1, 0]);
  });

  test('a frame that could not even name its tenant is every tenant’s, of that table alone', async () => {
    const table = 'fit_notes';
    if (entityForTable(table) === undefined) {
      entity(table, {
        tenant: 'orgId',
        columns: { id: textColumn().primaryKey(), orgId: textColumn() },
      });
    }
    const note = doc({ table, after: { id: 'n1', orgId: 'acme' }, orgId: 't'.repeat(5_000) });
    const bare = bareEnvelope(note, stamp);
    expect([await page('acme', table, bare), await page('globex', table, bare)]).toEqual([1, 1]);
    expect(await page('acme', 'docs', bare)).toBe(0);
    // A re-read shows nobody a row. A ROW that names no tenant still opens no tenant's window.
    const row = encodeEnvelope({ ...note, orgId: null }, 2, 'p');
    expect(await page('acme', table, row)).toBe(0);
  });

  test('a topic is found by the row, unless its param or the record’s key is what was left out', () => {
    const channel = (params: readonly string[], key: string) =>
      ({
        params,
        records: [
          { table: 'docs', key: (row: Record<string, unknown>) => t.string.parse(row[key]) },
        ],
      }) as unknown as Channel;
    const fitted = parseEnvelope(fitEnvelope(doc(), stamp, LIMIT))?.change ?? doc();
    expect(routable([channel(['orgId'], 'id')], fitted)).toBe(true);
    expect(routable([channel(['body'], 'id')], fitted)).toBe(false);
    expect(routable([channel(['orgId'], 'body')], fitted)).toBe(false);
  });
});

test('a bus that names no limit and refuses one row is not stopped by it', async () => {
  const bus = new InProcessTransport();
  const real = bus.publish.bind(bus);
  const heard: string[] = [];
  await bus.subscribe('x.change.>', (payload) => heard.push(payload));
  bus.publish = (subject, payload) =>
    payload.includes('poison')
      ? Promise.reject(new TypeError('too large'))
      : real(subject, payload);
  const { replicator, feed, timers } = rig(bus);
  await replicator.start();
  const poison = { ...change(5), after: { id: 'p5', body: 'poison' } } as ChangeEvent;
  for (let run = 0; run < 3; run += 1) {
    await feed.deliver(poison);
    await turns();
    timers.fire();
    await turns();
  }
  await feed.deliver(change(6));
  const read = heard.map((payload) => parseEnvelope(payload)?.change).filter(Boolean);
  expect(read.map((each) => [each?.lsn, each?.oversized])).toEqual([
    [change(5).lsn, true],
    [change(6).lsn, undefined],
  ]);
});

test('a topic too long for the wire is refused to whoever asked for it', () => {
  expect(topic('room', 'a'.repeat(2_043))).toHaveLength(2_048);
  let refused: unknown;
  try {
    topic('room', 'a'.repeat(2_044));
  } catch (error) {
    refused = error;
  }
  expect(refused).toBeUltimateError('X_TOPIC_FORBIDDEN');
  expect(String(refused).length).toBeLessThan(600);
});
