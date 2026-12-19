// `svixKey` keeps the key bytes the mac is computed over. They are the caller's buffer until
// snapshotted: a caller that clears its secret after building the key must not break verification.

import { describe, expect, test } from 'bun:test';
import { frozenClock } from '@ultimat3/core';
import { RESEND_SECRET, svixSignature } from './delivery-event-fixture';
import { svixKey, svixSecretBytes, verifySvix } from './resend-signature';

const ID = 'msg_2KWPBgLlAfxdpx2AI54pPJ85f4W';
const TIMESTAMP = '1791288000'; // 2026-10-06T12:00:00Z
const clock = frozenClock('2026-10-06T12:01:00.000Z');

describe('svixKey', () => {
  // Cleared while the key is still being built: only a copy taken before the await survives.
  test('a caller clearing its buffer while the key is built changes nothing', async () => {
    const bytes = svixSecretBytes(RESEND_SECRET);
    const pending = svixKey(bytes);
    bytes.fill(0);
    const key = await pending;
    const body = '{"type":"email.sent"}';
    const headers = {
      id: ID,
      timestamp: TIMESTAMP,
      signature: await svixSignature(ID, TIMESTAMP, body),
    };
    await expect(verifySvix(headers, body, { key, toleranceMs: 300_000, clock })).resolves.toEqual({
      eventId: ID,
    });
  });
});
