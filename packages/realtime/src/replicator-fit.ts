// A change the bus will not take whole, made to fit. The row goes out without its largest values,
// named in `omitted`, under a frame only a node that knows to RE-READ understands: an older one drops
// it and learns of the hole from the next sequence. Refused and retried instead, one large row held
// back every change behind it, for every tenant.

import { logger } from '@ultimat3/core';
import type { ChangeEvent } from './changefeed';
import type { LiveRow } from './json';
import { type EnvelopeSource, encodeEnvelope } from './replicator-envelope';

export interface EnvelopeStamp {
  readonly seq: number;
  readonly producer: string;
  readonly source?: EnvelopeSource | undefined;
  readonly from?: string | undefined;
  readonly carries?: string | undefined;
}

const utf8 = new TextEncoder();
const bytesOf = (text: string): number => utf8.encode(text).length;

const without = (row: LiveRow | null, names: ReadonlySet<string>): LiveRow | null =>
  row === null
    ? null
    : (Object.fromEntries(Object.entries(row).filter(([name]) => !names.has(name))) as LiveRow);

/** Every property of either image, largest first. */
function bySize(change: ChangeEvent): readonly string[] {
  const sizes = new Map<string, number>();
  for (const row of [change.before, change.after]) {
    for (const [name, value] of Object.entries(row ?? {})) {
      // A `Uint8Array` crosses as base64; anything else costs what its JSON does.
      const size =
        value instanceof Uint8Array ? value.length * 2 : (JSON.stringify(value) ?? '').length;
      sizes.set(name, Math.max(sizes.get(name) ?? 0, size));
    }
  }
  return [...sizes].sort((a, b) => b[1] - a[1]).map(([name]) => name);
}

const tables = new Set<string>();

/** Once per table: a document saved every second is one line, not one a second. Never a value. */
function say(table: string, bytes: number, limit: number, omitted: readonly string[]): void {
  if (tables.has(table)) return;
  tables.add(table);
  logger.warn('realtime.change_oversized', {
    cause: `a change to "${table}" is ${bytes} bytes and the bus takes ${limit}, so it went out without ${omitted.join(', ')}, and each node re-reads the lists that show such a row`,
    fix: 'max_payload: 8MB   # in the NATS server config; or keep the large value in storage and its key in the row',
    table,
    bytes,
    limit,
    omitted,
  });
}

/** For a test: what was said is forgotten. */
export const forgetOversized = (): void => tables.clear();

/** Most characters of a tenant id a frame with nothing else in it still carries. */
const BARE_TENANT = 1_024;

/**
 * The change with nothing left to refuse: its table, its place in the stream, and the tenant if
 * that is an id and not a text. With none, every tenant's lists of the table are read again.
 */
export const bareEnvelope = (
  { table, op, lsn, txid, at, orgId, before, after }: ChangeEvent,
  { seq, producer, source, from, carries }: EnvelopeStamp,
): string =>
  encodeEnvelope(
    {
      table,
      op,
      lsn,
      txid,
      at,
      orgId: orgId === null || orgId.length > BARE_TENANT ? null : orgId,
      before: before === null ? null : ({} as LiveRow),
      after: after === null ? null : ({} as LiveRow),
      write: null,
      oversized: true,
    },
    seq,
    producer,
    source,
    from,
    carries,
  );

/** The change as the bus carries it: whole when it fits `limit` (none known: always). */
export function fitEnvelope(
  change: ChangeEvent,
  stamp: EnvelopeStamp,
  limit: number | undefined,
): string {
  const { seq, producer, source, from, carries } = stamp;
  const whole = encodeEnvelope(change, seq, producer, source, from, carries);
  if (limit === undefined || whole.length * 3 <= limit) return whole;
  const bytes = bytesOf(whole);
  if (bytes <= limit) return whole;
  const names = bySize(change);
  const gone = new Set<string>(change.omitted);
  let text = whole;
  for (const name of names) {
    gone.add(name);
    text = encodeEnvelope(
      {
        ...change,
        before: without(change.before, gone),
        after: without(change.after, gone),
        omitted: [...gone],
        oversized: true,
      },
      seq,
      producer,
      source,
      from,
      carries,
    );
    if (bytesOf(text) <= limit) break;
  }
  say(change.table, bytes, limit, [...gone]);
  // The tenant id alone may be what does not fit.
  return bytesOf(text) <= limit ? text : bareEnvelope(change, stamp);
}
