// The browser half against a stub host: permission asked only when undecided, the key from the
// page's meta handed to `pushManager.subscribe` as bytes, the subscription saved with the page's
// locale and the device's zone — and the server told BEFORE the browser on unsubscribe.

import { describe, expect, test } from 'bun:test';
import type { PushClientHost, PushSubscriptionInput, PushSubscriptionLike } from './push-client';
import { pushPermission, subscribeToPush, unsubscribeFromPush } from './push-client';
import { DEV_VAPID_KEYS } from './vapid-keys';

/** The page's key as the bytes `pushManager.subscribe` takes. */
const base64urlBytes = (text: string): Uint8Array => {
  const standard = text.replaceAll('-', '+').replaceAll('_', '/');
  const binary = atob(standard.padEnd(Math.ceil(standard.length / 4) * 4, '='));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
};

interface Recorder {
  readonly log: string[];
  subscribedWith?: Uint8Array;
}

function host(
  overrides: Partial<PushClientHost> & {
    readonly permission?: 'default' | 'denied' | 'granted';
    readonly answer?: 'default' | 'denied' | 'granted';
    readonly existing?: boolean;
    /** The server key the existing subscription was made with. */
    readonly existingKey?: Uint8Array;
  },
  recorder: Recorder,
): PushClientHost {
  const subscription: PushSubscriptionLike = {
    endpoint: 'https://fcm.example.test/send/1',
    ...(overrides.existingKey === undefined
      ? {}
      : { options: { applicationServerKey: overrides.existingKey.slice().buffer } }),
    toJSON: () => ({
      endpoint: 'https://fcm.example.test/send/1',
      expirationTime: null,
      keys: { p256dh: 'BPk', auth: 'au' },
    }),
    unsubscribe: async () => {
      recorder.log.push('browser:unsubscribe');
      return true;
    },
  };
  return {
    serviceWorker: {
      ready: Promise.resolve({
        pushManager: {
          getSubscription: async () => (overrides.existing === true ? subscription : null),
          subscribe: async (options) => {
            recorder.log.push(`subscribe:userVisibleOnly=${String(options.userVisibleOnly)}`);
            recorder.subscribedWith = options.applicationServerKey;
            return subscription;
          },
        },
      }),
    },
    notification: {
      permission: overrides.permission ?? 'default',
      requestPermission: async () => {
        recorder.log.push('prompt');
        return overrides.answer ?? 'granted';
      },
    },
    pushKey: DEV_VAPID_KEYS.publicKey,
    locale: 'de',
    timeZone: 'Europe/Berlin',
    ...overrides,
  };
}

describe('unit · @ultimat3/pwa/client', () => {
  test('asks, subscribes with the meta key as 65 bytes, and saves locale and zone', async () => {
    const recorder: Recorder = { log: [] };
    const saved: PushSubscriptionInput[] = [];
    const outcome = await subscribeToPush(
      {
        save: async (input) => {
          saved.push(input);
        },
      },
      host({}, recorder),
    );
    expect(outcome).toEqual({ status: 'subscribed', endpoint: 'https://fcm.example.test/send/1' });
    expect(recorder.log).toEqual(['prompt', 'subscribe:userVisibleOnly=true']);
    expect(recorder.subscribedWith?.byteLength).toBe(65);
    expect(recorder.subscribedWith?.[0]).toBe(4);
    expect(saved).toEqual([
      {
        endpoint: 'https://fcm.example.test/send/1',
        expirationTime: null,
        keys: { p256dh: 'BPk', auth: 'au' },
        locale: 'de',
        timeZone: 'Europe/Berlin',
      },
    ]);
  });

  test('a decided permission is not asked again; an existing subscription is re-saved, not replaced', async () => {
    const recorder: Recorder = { log: [] };
    let saves = 0;
    await subscribeToPush(
      {
        save: async () => {
          saves += 1;
        },
      },
      host({ permission: 'granted', existing: true }, recorder),
    );
    expect(recorder.log).toEqual([]);
    expect(saves).toBe(1);
  });

  test('denied, unsupported and unconfigured are outcomes — and nothing is saved', async () => {
    const recorder: Recorder = { log: [] };
    const save = async (): Promise<void> => expect.unreachable('nothing to save');
    expect(await subscribeToPush({ save }, host({ answer: 'denied' }, recorder))).toEqual({
      status: 'denied',
    });
    expect(await subscribeToPush({ save }, host({ serviceWorker: undefined }, recorder))).toEqual({
      status: 'unsupported',
    });
    expect(await subscribeToPush({ save }, host({ pushKey: null }, recorder))).toEqual({
      status: 'unconfigured',
    });
    expect(pushPermission(host({ notification: undefined }, recorder))).toBe('unsupported');
    expect(pushPermission(host({ permission: 'default' }, recorder))).toBe('prompt');
  });

  test('after a key rotation the old subscription is unsubscribed and replaced, never re-saved', async () => {
    const run = async (existingKey: Uint8Array) => {
      const recorder: Recorder = { log: [] };
      await subscribeToPush(
        { save: async () => void recorder.log.push('save') },
        host({ permission: 'granted', existing: true, existingKey }, recorder),
      );
      return recorder.log;
    };
    const current = base64urlBytes(DEV_VAPID_KEYS.publicKey);
    const rotated = current.slice();
    rotated[64] = (rotated[64] ?? 0) ^ 0xff;
    // Made with the key the page names: kept and re-saved.
    expect(await run(current)).toEqual(['save']);
    // Made with another: gone from the browser, subscribed anew, and only THAT saved.
    expect(await run(rotated)).toEqual([
      'browser:unsubscribe',
      'subscribe:userVisibleOnly=true',
      'save',
    ]);
  });

  test('an endpoint another person holds is replaced once: unsubscribed, subscribed anew, saved', async () => {
    const held = Object.assign(new TypeError('held'), { code: 'X_PWA_PUSH_ENDPOINT_HELD' });
    const replacement: PushSubscriptionLike = {
      endpoint: 'https://fcm.example.test/send/2',
      toJSON: () => ({
        endpoint: 'https://fcm.example.test/send/2',
        expirationTime: null,
        keys: { p256dh: 'BNew', auth: 'new' },
      }),
      unsubscribe: async () => true,
    };
    const run = async (refusals: readonly unknown[]) => {
      const recorder: Recorder = { log: [] };
      const pending = [...refusals];
      const base = host({ permission: 'granted', existing: true }, recorder);
      const ready = await base.serviceWorker?.ready;
      if (ready === undefined) return expect.unreachable('the stub host has a worker');
      const withReplacement: PushClientHost = {
        ...base,
        serviceWorker: {
          ready: Promise.resolve({
            pushManager: {
              getSubscription: () => ready.pushManager.getSubscription(),
              subscribe: async (options) => {
                await ready.pushManager.subscribe(options);
                return replacement;
              },
            },
          }),
        },
      };
      const outcome = await subscribeToPush(
        {
          save: async (input) => {
            recorder.log.push(`save ${input.endpoint} ${input.keys.p256dh}`);
            const refusal = pending.shift();
            if (refusal !== undefined) throw refusal;
          },
        },
        withReplacement,
      ).catch((error: unknown) => error);
      return { log: recorder.log, outcome };
    };
    expect(await run([held])).toEqual({
      log: [
        'save https://fcm.example.test/send/1 BPk',
        'browser:unsubscribe',
        'subscribe:userVisibleOnly=true',
        'save https://fcm.example.test/send/2 BNew',
      ],
      outcome: { status: 'subscribed', endpoint: 'https://fcm.example.test/send/2' },
    });
    // Once: a second refusal is the server's answer, not a loop.
    expect(await run([held, held])).toMatchObject({ outcome: held });
    // Any other refusal is the caller's, and the browser's subscription is left alone.
    const other = Object.assign(new TypeError('denied'), { code: 'X_ACTION_DENIED' });
    expect(await run([other])).toEqual({
      log: ['save https://fcm.example.test/send/1 BPk'],
      outcome: other,
    });
  });

  test('unsubscribe tells the server first, then the browser', async () => {
    const recorder: Recorder = { log: [] };
    const removed = await unsubscribeFromPush(
      {
        remove: async ({ endpoint }) => {
          recorder.log.push(`server:${endpoint}`);
        },
      },
      host({ existing: true }, recorder),
    );
    expect(removed).toBe(true);
    expect(recorder.log).toEqual(['server:https://fcm.example.test/send/1', 'browser:unsubscribe']);
    expect(await unsubscribeFromPush({ remove: async () => undefined }, host({}, recorder))).toBe(
      false,
    );
  });
});
