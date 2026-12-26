import { afterEach, describe, expect, test } from 'bun:test';
import { recordingClient, setDbClient } from '@ultimat3/db';
import { commitReader, seenIn } from './seen-commits';

afterEach(() => setDbClient(undefined));

describe('which commits a read begun now would hold', () => {
  test('those that ended before it: not one still running, nor one that has not begun', () => {
    const seen = seenIn('740:750:740,748');
    expect(['739', '741', '749'].map(seen)).toEqual([true, true, true]);
    expect(['740', '748', '750', '751'].map(seen)).toEqual([false, false, false, false]);
    expect(seenIn('750:750:')('749')).toBe(true);
  });

  test('the stream counts in 32 bits, and starts again where the database goes on', () => {
    const epoch = 2n ** 32n;
    // Just past a start: what is numbered high ended before it, what is numbered low is of now.
    const after = seenIn(`${String(epoch + 5n)}:${String(epoch + 9n)}:${String(epoch + 5n)}`);
    expect(after('4294967290')).toBe(true);
    expect(after('8')).toBe(true);
    expect(after('5')).toBe(false);
    expect(after('9')).toBe(false);
    // Just before one: a low number is a transaction still to come.
    const before = seenIn(`${String(epoch - 3n)}:${String(epoch - 2n)}:`);
    expect(before('4294967290')).toBe(true);
    expect(before('2')).toBe(false);
  });

  test('one that names no transaction, or a snapshot nobody can read, is nothing to wait for', () => {
    expect(seenIn('740:750:740')('producer-1')).toBe(true);
    expect(seenIn('740:750:740')('')).toBe(true);
    expect(seenIn('')('740')).toBe(true);
  });

  test('and it says whether all are over up to one, however the stream counts it', () => {
    const { over } = seenIn('740:750:740,748');
    expect(['739', '740', '741', '751'].map((txid) => over(txid))).toEqual([
      true,
      false,
      false,
      false,
    ]);
    const epoch = 2n ** 32n;
    const later = seenIn(`${String(epoch + 5n)}:${String(epoch + 5n)}:`);
    expect(['4294967290', '4', '5'].map((txid) => later.over(txid))).toEqual([true, true, false]);
    // Of a snapshot that cannot be read there is nothing to wait for.
    expect(seenIn('').over('740')).toBe(true);
  });

  test('is asked of the database this process reads, and of none where there is none', async () => {
    expect(commitReader()).toBeUndefined();
    const client = recordingClient().on('pg_current_snapshot', { rows: [{ snapshot: '5:9:5' }] });
    setDbClient(client);
    const seen = await commitReader()?.();
    expect([seen?.('5'), seen?.('6')]).toEqual([false, true]);
    expect(client.texts).toHaveLength(1);
  });
});
