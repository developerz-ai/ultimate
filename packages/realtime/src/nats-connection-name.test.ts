// Tests for the NATS connection name: every connection of every app named apart, read at dial.

import { afterEach, describe, expect, test } from 'bun:test';
import { installTelemetry } from '@ultimat3/core/adapter';
import { natsConnectionName } from './nats-connection-name';

let release: (() => void) | undefined;
afterEach(() => release?.());

describe('natsConnectionName', () => {
  test('is ultimate/<app>/<role>/<host>/<pid>', () => {
    expect(
      natsConnectionName({ app: 'shop', role: 'worker', host: 'shop-worker-7f9c', pid: 41 }),
    ).toBe('ultimate/shop/worker/shop-worker-7f9c/41');
  });

  // Two supervised `sync` children in one container share app, role and host: only the pid
  // says which of them dropped.
  test('two processes of one role in one container are named apart', () => {
    const one = natsConnectionName({ app: 'shop', role: 'sync', host: 'h', pid: 7 });
    const two = natsConnectionName({ app: 'shop', role: 'sync', host: 'h', pid: 8 });
    expect(one).not.toBe(two);
  });

  test('an unset role is web, as the boot reads it', () => {
    expect(natsConnectionName({ app: 'shop', role: undefined, host: 'h', pid: 1 })).toBe(
      'ultimate/shop/web/h/1',
    );
  });

  test('a separator inside a part cannot forge another part', () => {
    expect(natsConnectionName({ app: 'a/b c', role: 'sync', host: 'h/1', pid: 2 })).toBe(
      'ultimate/a-b-c/sync/h-1/2',
    );
  });

  test('by default the app is the installed service name, read at each call', () => {
    release = installTelemetry({ serviceName: 'billing' });
    expect(natsConnectionName()).toMatch(
      new RegExp(`^ultimate/billing/[^/]+/[^/]+/${process.pid}$`),
    );
  });
});
