// Golden payloads for APNs: the headers and body a send carries, per shape — background data, an
// alert, a collapse id, the expiration a TTL becomes, the priority urgency picks. Apple refuses a
// background push at priority 10 and drops an alert whose `aps` is misspelled, silently.

import { describe, expect, test } from 'bun:test';
import { apnsRequest } from './apns';
import type { RenderedNativePush } from './push-message';

const NOW = 1_800_000_000;
const TOPIC = 'com.example.app';

const alert = (over: Partial<RenderedNativePush> = {}): RenderedNativePush => ({
  title: 'New reply',
  body: 'Ada answered your post',
  url: '/posts/42',
  collapse: undefined,
  ttlSeconds: 86_400,
  urgent: true,
  ...over,
});

describe('unit · apnsRequest golden payloads', () => {
  test('data only: background push type, priority 5, content-available, no expiration', () => {
    expect(apnsRequest({ kind: 'data', data: { postId: '42' } }, TOPIC, NOW)).toEqual({
      headers: { 'apns-topic': TOPIC, 'apns-push-type': 'background', 'apns-priority': '5' },
      body: '{"postId":"42","aps":{"content-available":1}}',
    });
  });

  test('an alert: alert push type, priority 10, expiration = now + TTL, url beside aps', () => {
    expect(apnsRequest({ kind: 'alert', push: alert() }, TOPIC, NOW)).toEqual({
      headers: {
        'apns-topic': TOPIC,
        'apns-push-type': 'alert',
        'apns-priority': '10',
        'apns-expiration': String(NOW + 86_400),
      },
      body: '{"aps":{"alert":{"title":"New reply","body":"Ada answered your post"}},"url":"/posts/42"}',
    });
  });

  test('a collapse id Apple takes goes as it is; any other goes as its fingerprint', () => {
    const idOf = (collapse: string): string | undefined =>
      apnsRequest({ kind: 'alert', push: alert({ collapse }) }, TOPIC, NOW).headers[
        'apns-collapse-id'
      ];
    // 64 bytes is Apple's limit, and a header carries printable ASCII alone.
    for (const kept of ['post:p1', 'my thread', 'x'.repeat(64)]) expect(idOf(kept)).toBe(kept);
    const uuids =
      'comment:0191c2a4-0000-7000-8000-000000000001:0191c2a4-0000-7000-8000-000000000002';
    const odd = [
      'x'.repeat(65),
      uuids,
      'é'.repeat(33),
      'предложение:5',
      '通知:7',
      '📦',
      'a\nb',
      ' a',
      'a ',
    ];
    for (const tag of odd) {
      const id = idOf(tag) ?? '';
      expect(id).toMatch(/^[0-9a-f]{16}$/);
      // The same tag is the same id: a second push still replaces the first.
      expect(idOf(tag)).toBe(id);
      expect(new Headers({ 'apns-collapse-id': id }).get('apns-collapse-id')).toBe(id);
    }
    expect(new Set(odd.map(idOf)).size).toBe(odd.length);
  });

  test('a collapse id and a non-urgent alert: apns-collapse-id, priority 5', () => {
    const { headers } = apnsRequest(
      { kind: 'alert', push: alert({ collapse: 'thread-42', urgent: false, ttlSeconds: 60 }) },
      TOPIC,
      NOW,
    );
    expect(headers).toEqual({
      'apns-topic': TOPIC,
      'apns-push-type': 'alert',
      'apns-priority': '5',
      'apns-expiration': String(NOW + 60),
      'apns-collapse-id': 'thread-42',
    });
  });

  test('a data key named aps cannot replace the content-available block', () => {
    const { body } = apnsRequest({ kind: 'data', data: { aps: 'x' } }, TOPIC, NOW);
    expect(JSON.parse(body)).toEqual({ aps: { 'content-available': 1 } });
  });

  test('sound, category and interruption level ride inside aps, after the alert', () => {
    const { body } = apnsRequest(
      {
        kind: 'alert',
        push: alert({ sound: 'default', category: 'reply', interruptionLevel: 'passive' }),
      },
      TOPIC,
      NOW,
    );
    expect(body).toBe(
      '{"aps":{"alert":{"title":"New reply","body":"Ada answered your post"},"sound":"default",' +
        '"category":"reply","interruption-level":"passive"},"url":"/posts/42"}',
    );
  });

  test('a channel id is Android-only: the APNs request is byte identical without it', () => {
    expect(
      apnsRequest({ kind: 'alert', push: alert({ channelId: 'mentions' }) }, TOPIC, NOW),
    ).toEqual(apnsRequest({ kind: 'alert', push: alert() }, TOPIC, NOW));
  });
});
