// The verify helpers `webhookReceiver()` takes, against PUBLISHED vectors: the Standard Webhooks
// reference libraries' symmetric v1 case, GitHub's `X-Hub-Signature-256` example and Slack's
// `v0` example. Mac before window (stale means authentic), every listed signature and secret
// tried, and a secret that cannot verify refused where it is written.

import { describe, expect, test } from 'bun:test';
import { frozenClock, hmac, isUltimateError } from '@ultimat3/core';
import type { JsonValue } from '@ultimat3/schema';
import type {
  ReceivedEvent,
  WebhookAnswer,
  WebhookInbound,
  WebhookReceiverDefinition,
} from './webhook-receiver-types';
import { type HmacSignatureOptions, hmacSignature } from './webhook-scheme-hmac';
import { standardWebhooks } from './webhook-scheme-standard';

const inbound = (body: string, headers: Record<string, string>): WebhookInbound => {
  const bytes = new TextEncoder().encode(body);
  const url = new URL('https://app.test/hooks/vendor');
  return {
    bytes,
    headers: new Headers(headers),
    params: {},
    url,
    request: () => new Request(url, { method: 'POST', headers, body: bytes }),
  };
};

const codeOf = async (run: () => unknown): Promise<string | undefined> => {
  try {
    await run();
  } catch (error) {
    if (isUltimateError(error)) return error.code;
    throw error;
  }
  return undefined;
};

/** A verified delivery's event: a scheme helper never answers the request itself. */
const eventOf = async <P extends JsonValue>(
  verified: Promise<ReceivedEvent<P> | WebhookAnswer>,
): Promise<ReceivedEvent<P>> => {
  const result = await verified;
  if ('answer' in result) expect.unreachable('the scheme answered the request instead of an event');
  return result;
};

// libraries/*/tests in github.com/standard-webhooks/standard-webhooks (default* constants).
const SW = {
  secret: 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw',
  id: 'msg_p5jXN8AQM9LWM0D4loKWxJek',
  timestamp: '1614265330',
  body: '{"test": 2432232314}',
  signature: 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=',
};
const swClock = frozenClock(new Date(Number(SW.timestamp) * 1_000).toISOString());
const swHeaders = (signature = SW.signature, timestamp = SW.timestamp) => ({
  'webhook-id': SW.id,
  'webhook-timestamp': timestamp,
  'webhook-signature': signature,
});

describe('standardWebhooks', () => {
  test('the published v1 vector verifies; the signed webhook-id is the eventId', async () => {
    const verify = standardWebhooks({ secret: SW.secret, clock: swClock });
    expect(await verify(inbound(SW.body, swHeaders()))).toEqual({
      eventId: SW.id,
      topic: undefined,
      payload: { test: 2432232314 },
    });
  });

  test('is a verify webhookReceiver takes as written', () => {
    const verify: WebhookReceiverDefinition['verify'] = standardWebhooks({ secret: SW.secret });
    expect(typeof verify).toBe('function');
  });

  test('the secret without its whsec_ prefix is the same key', async () => {
    const verify = standardWebhooks({ secret: SW.secret.slice(6), clock: swClock });
    expect(await verify(inbound(SW.body, swHeaders()))).toEqual(
      expect.objectContaining({ eventId: SW.id }),
    );
  });

  test('a rotation: any listed signature under any listed secret verifies; other versions never', async () => {
    const other = `whsec_${btoa('another-secret-of-24-byte')}`;
    const verify = standardWebhooks({ secret: [other, SW.secret], clock: swClock });
    const listed = `v1,AAAA ${SW.signature}`;
    expect((await eventOf(verify(inbound(SW.body, swHeaders(listed))))).eventId).toBe(SW.id);
    const mac = SW.signature.slice(3);
    expect(await codeOf(() => verify(inbound(SW.body, swHeaders(`v1a,${mac} v2,${mac}`))))).toBe(
      'X_WEBHOOK_SIGNATURE_INVALID',
    );
  });

  test('a body, id or timestamp changed in transit is X_WEBHOOK_SIGNATURE_INVALID', async () => {
    const verify = standardWebhooks({ secret: SW.secret, clock: swClock });
    expect(await codeOf(() => verify(inbound('{"test": 1}', swHeaders())))).toBe(
      'X_WEBHOOK_SIGNATURE_INVALID',
    );
    const otherId = { ...swHeaders(), 'webhook-id': 'msg_other' };
    expect(await codeOf(() => verify(inbound(SW.body, otherId)))).toBe(
      'X_WEBHOOK_SIGNATURE_INVALID',
    );
    expect(
      await codeOf(() => verify(inbound(SW.body, swHeaders(SW.signature, '1614265331')))),
    ).toBe('X_WEBHOOK_SIGNATURE_INVALID');
    expect(await codeOf(() => verify(inbound(SW.body, {})))).toBe('X_WEBHOOK_SIGNATURE_INVALID');
  });

  test('authentic and outside the window, either way, is X_WEBHOOK_SIGNATURE_STALE', async () => {
    const late = frozenClock(new Date((Number(SW.timestamp) + 301) * 1_000).toISOString());
    const early = frozenClock(new Date((Number(SW.timestamp) - 301) * 1_000).toISOString());
    for (const clock of [late, early]) {
      const verify = standardWebhooks({ secret: SW.secret, clock });
      expect(await codeOf(() => verify(inbound(SW.body, swHeaders())))).toBe(
        'X_WEBHOOK_SIGNATURE_STALE',
      );
      // Mac first: a forged and old delivery is INVALID, never "stale".
      expect(await codeOf(() => verify(inbound('{}', swHeaders())))).toBe(
        'X_WEBHOOK_SIGNATURE_INVALID',
      );
    }
    const wide = standardWebhooks({ secret: SW.secret, clock: late, toleranceSeconds: 600 });
    expect((await eventOf(wide(inbound(SW.body, swHeaders())))).eventId).toBe(SW.id);
  });

  test('the default event reads topic from a JSON `type`; a non-JSON body is X_BODY_INVALID', async () => {
    const key = Uint8Array.from(atob(SW.secret.slice(6)), (char) => char.charCodeAt(0));
    const signed = (body: string) =>
      swHeaders(`v1,${hmac('sha256', key, `${SW.id}.${SW.timestamp}.${body}`, 'base64')}`);
    const verify = standardWebhooks({ secret: SW.secret, clock: swClock });
    const body = '{"type":"contact.created","data":{"id":"c_1"}}';
    expect((await eventOf(verify(inbound(body, signed(body))))).topic).toBe('contact.created');
    expect(await codeOf(() => verify(inbound('not json', signed('not json'))))).toBe(
      'X_BODY_INVALID',
    );
  });

  test('a Svix sender: the same scheme under svix-* header names', async () => {
    const verify = standardWebhooks({
      secret: SW.secret,
      clock: swClock,
      headerNames: { id: 'svix-id', timestamp: 'svix-timestamp', signature: 'svix-signature' },
    });
    const svix = {
      'svix-id': SW.id,
      'svix-timestamp': SW.timestamp,
      'svix-signature': SW.signature,
    };
    expect((await eventOf(verify(inbound(SW.body, svix)))).eventId).toBe(SW.id);
    expect(await codeOf(() => verify(inbound(SW.body, swHeaders())))).toBe(
      'X_WEBHOOK_SIGNATURE_INVALID',
    );
  });

  test('the window is held to the millisecond, a fractional tolerance included', async () => {
    const signedAt = Number(SW.timestamp) * 1_000;
    const at = (ms: number) => frozenClock(new Date(signedAt + ms).toISOString());
    const inside = standardWebhooks({ secret: SW.secret, clock: at(1_500), toleranceSeconds: 1.5 });
    expect((await eventOf(inside(inbound(SW.body, swHeaders())))).eventId).toBe(SW.id);
    const past = standardWebhooks({ secret: SW.secret, clock: at(1_501), toleranceSeconds: 1.5 });
    expect(await codeOf(() => past(inbound(SW.body, swHeaders())))).toBe(
      'X_WEBHOOK_SIGNATURE_STALE',
    );
    const justPast = standardWebhooks({ secret: SW.secret, clock: at(300_001) });
    expect(await codeOf(() => justPast(inbound(SW.body, swHeaders())))).toBe(
      'X_WEBHOOK_SIGNATURE_STALE',
    );
  });

  test('the app maps the verified delivery: an org, a topic, its own payload', async () => {
    const verify = standardWebhooks({
      secret: SW.secret,
      clock: swClock,
      event: (delivery) => ({
        eventId: `${delivery.id}`,
        orgId: 'org_1',
        topic: 'test',
        payload: { at: delivery.timestampSeconds ?? 0, text: delivery.text },
      }),
    });
    expect(await verify(inbound(SW.body, swHeaders()))).toEqual({
      eventId: SW.id,
      orgId: 'org_1',
      topic: 'test',
      payload: { at: 1614265330, text: SW.body },
    });
  });

  test('a secret that is empty or not base64 is X_CONFIG_INVALID where it is written', async () => {
    for (const secret of ['', 'whsec_', 'whsec_%%%not-base64%%%', [] as string[]]) {
      expect(await codeOf(() => standardWebhooks({ secret }))).toBe('X_CONFIG_INVALID');
    }
  });
});

describe('hmacSignature', () => {
  test("GitHub's published X-Hub-Signature-256 example verifies; the app maps the event", async () => {
    const verify = hmacSignature({
      header: 'x-hub-signature-256',
      secret: "It's a Secret to Everybody",
      algorithm: 'sha256',
      encoding: 'hex',
      prefix: 'sha256=',
      event: (delivery) => ({ eventId: 'gh-1', payload: delivery.text }),
    });
    const given = 'sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17';
    expect(await verify(inbound('Hello, World!', { 'x-hub-signature-256': given }))).toEqual({
      eventId: 'gh-1',
      payload: 'Hello, World!',
    });
    expect(
      await codeOf(() =>
        verify(inbound('Hello, World!', { 'x-hub-signature-256': given.slice(7) })),
      ),
    ).toBe('X_WEBHOOK_SIGNATURE_INVALID');
    expect(
      await codeOf(() => verify(inbound('Hello, World?', { 'x-hub-signature-256': given }))),
    ).toBe('X_WEBHOOK_SIGNATURE_INVALID');
  });

  test("Slack's published v0 example verifies over its timestamp, inside the window only", async () => {
    const body =
      'token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&team_domain=testteamnow&channel_id=G8PSS9T3V&channel_name=foobar&user_id=U2CERLKJA&user_name=roadrunner&command=%2Fwebhook-collect&text=&response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands%2FT1DC2JH3J%2F397700885554%2F96rGlfmibIGlgcZRskXaIFfN&trigger_id=398738663015.47445629121.803a0bc887a14d10d2c447fce8b6703c';
    const headers = {
      'x-slack-request-timestamp': '1531420618',
      'x-slack-signature': 'v0=a2114d57b48eac39b9ad189dd8316235a7b4a8d21a10bd27519666489c69b503',
    };
    const slack = (at: number) =>
      hmacSignature({
        header: 'x-slack-signature',
        secret: '8f742231b10e8888abcd99yyyzzz85a5',
        algorithm: 'sha256',
        encoding: 'hex',
        prefix: 'v0=',
        timestampHeader: 'x-slack-request-timestamp',
        signedFrame: { before: 'v0:', between: ':' },
        clock: frozenClock(new Date(at * 1_000).toISOString()),
        event: (delivery) => ({ eventId: `slack-${delivery.timestampSeconds}`, payload: null }),
      });
    expect((await eventOf(slack(1531420618 + 299)(inbound(body, headers)))).eventId).toBe(
      'slack-1531420618',
    );
    expect(await codeOf(() => slack(1531420618 + 301)(inbound(body, headers)))).toBe(
      'X_WEBHOOK_SIGNATURE_STALE',
    );
    const moved = { ...headers, 'x-slack-request-timestamp': '1531420619' };
    expect(await codeOf(() => slack(1531420618)(inbound(body, moved)))).toBe(
      'X_WEBHOOK_SIGNATURE_INVALID',
    );
  });

  test('with a timestamp header and no signedFrame, the mac covers "<timestamp>.<body>"', async () => {
    const at = 1_700_000_000;
    const verify = hmacSignature({
      header: 'x-sig',
      secret: ['old-secret', 'new-secret'],
      algorithm: 'sha1',
      encoding: 'base64',
      timestampHeader: 'x-ts',
      clock: frozenClock(new Date(at * 1_000).toISOString()),
      event: (delivery) => ({ eventId: 'e', payload: delivery.json ?? null }),
    });
    const given = hmac('sha1', 'new-secret', `${at}.{"a":1}`, 'base64');
    expect(await verify(inbound('{"a":1}', { 'x-sig': given, 'x-ts': `${at}` }))).toEqual({
      eventId: 'e',
      payload: { a: 1 },
    });
    expect(await codeOf(() => verify(inbound('{"a":1}', { 'x-sig': given, 'x-ts': 'soon' })))).toBe(
      'X_WEBHOOK_SIGNATURE_INVALID',
    );
  });

  // It said `signedContent`, which is no option: the author went looking for a key that is not there.
  test('the fix for a refused signature names only options hmacSignature takes', async () => {
    const options = {
      header: true,
      secret: true,
      algorithm: true,
      encoding: true,
      prefix: true,
      timestampHeader: true,
      toleranceSeconds: true,
      signedFrame: true,
      clock: true,
      event: true,
    } satisfies Record<keyof HmacSignatureOptions<JsonValue>, true>;
    const verify = hmacSignature({
      header: 'x-sig',
      secret: 's',
      algorithm: 'sha256',
      encoding: 'hex',
      event: () => ({ eventId: 'e', payload: null }),
    });
    const refused = await verify(inbound('{}', { 'x-sig': 'no' })).catch((error: unknown) => error);
    const fix = isUltimateError(refused) ? refused.fix : '';
    const compared = /compare (.*) with the vendor docs/.exec(fix)?.[1] ?? '';
    const named = compared.split(/, | and /);
    expect(named.length).toBeGreaterThan(3);
    expect(named.filter((name) => !(name in options))).toEqual([]);
  });

  test('a window with no timestamp to read, or no usable secret, is X_CONFIG_INVALID', async () => {
    const base = {
      header: 'x-sig',
      algorithm: 'sha256',
      encoding: 'hex',
      event: () => ({ eventId: 'e', payload: null }),
    } as const;
    expect(await codeOf(() => hmacSignature({ ...base, secret: 's', toleranceSeconds: 60 }))).toBe(
      'X_CONFIG_INVALID',
    );
    expect(await codeOf(() => hmacSignature({ ...base, secret: ['s', ''] }))).toBe(
      'X_CONFIG_INVALID',
    );
    expect(
      await codeOf(() => hmacSignature({ ...base, secret: 's', signedFrame: { between: ':' } })),
    ).toBe('X_CONFIG_INVALID');
    expect(
      await codeOf(() =>
        hmacSignature({ ...base, secret: 's', timestampHeader: 'x-ts', toleranceSeconds: -1 }),
      ),
    ).toBe('X_CONFIG_INVALID');
  });

  test('the frame cannot leave the timestamp out: the verifier always places it', async () => {
    const at = 1_700_000_000;
    const verify = hmacSignature({
      header: 'x-sig',
      secret: 's',
      algorithm: 'sha256',
      encoding: 'hex',
      timestampHeader: 'x-ts',
      signedFrame: { before: 't=', between: ',' },
      clock: frozenClock(new Date(at * 1_000).toISOString()),
      event: () => ({ eventId: 'e', payload: null }),
    });
    const given = hmac('sha256', 's', `t=${at},{}`, 'hex');
    expect(
      (await eventOf(verify(inbound('{}', { 'x-sig': given, 'x-ts': `${at}` })))).eventId,
    ).toBe('e');
    // A mac over the body alone is no longer a frame anyone can declare: it never verifies.
    const bodyOnly = hmac('sha256', 's', '{}', 'hex');
    expect(await codeOf(() => verify(inbound('{}', { 'x-sig': bodyOnly, 'x-ts': `${at}` })))).toBe(
      'X_WEBHOOK_SIGNATURE_INVALID',
    );
  });
});
