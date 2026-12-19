// The NATS rolling-deploy bridge, as one boot says it. While `NATS_LEGACY_SUBJECTS` is on, bare
// copies cross the account and unheaded bare messages are heard, so apps sharing it are NOT
// isolated — and until this warning, nothing at boot said so.

import { describe, expect, spyOn, test } from 'bun:test';
import { logger } from '@ultimat3/core';
import { FakeNatsBroker, fakeNatsConnect, InProcessTransport } from '@ultimat3/realtime/server';
import { selectBus } from './runtime-bus';

const NATS_URL = 'nats://bus.test:4222';

const warned = (env: Record<string, string>, override?: boolean): unknown[][] => {
  const warn = spyOn(logger, 'warn').mockImplementation(() => undefined);
  try {
    selectBus({
      env,
      realtime: { enabled: true },
      roles: ['web'],
      select: { connect: fakeNatsConnect(new FakeNatsBroker()), onError: () => undefined },
      ...(override === true ? { override: new InProcessTransport() } : {}),
    });
    return warn.mock.calls.filter(([message]) => String(message).includes('legacy subjects'));
  } finally {
    warn.mockRestore();
  }
};

describe('the legacy-subject bridge at boot', () => {
  test('on (the default) is warned ONCE, naming the exposure and NATS_LEGACY_SUBJECTS=0', () => {
    for (const env of [{ NATS_URL }, { NATS_URL, NATS_LEGACY_SUBJECTS: '1' }]) {
      const calls = warned(env);
      expect(calls).toHaveLength(1);
      const fields = JSON.stringify(calls[0]?.[1]);
      expect(fields).toContain('not isolated');
      expect(fields).toContain('NATS_LEGACY_SUBJECTS=0');
      expect(fields).toContain('32.1.0');
    }
  });

  test('off, on the in-process bus, or under a runtime.ts transport: nothing to say', () => {
    expect(warned({ NATS_URL, NATS_LEGACY_SUBJECTS: '0' })).toHaveLength(0);
    expect(warned({})).toHaveLength(0);
    expect(warned({ NATS_URL }, true)).toHaveLength(0);
  });
});
