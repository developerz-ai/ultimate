// Tests for the NATS connection name: every connection of every app named apart, read at dial.

import { afterEach, describe, expect, test } from 'bun:test';
import { installTelemetry } from '@ultimat3/core/adapter';
import { natsConnectionName } from './nats-connection-name';

let release: (() => void) | undefined;
afterEach(() => release?.());

describe('natsConnectionName', () => {
  test('is ultimate/<app>/<role>/<host>', () => {
    expect(natsConnectionName({ app: 'shop', role: 'worker', host: 'shop-worker-7f9c' })).toBe(
      'ultimate/shop/worker/shop-worker-7f9c',
    );
  });

  test('an unset role is web, as the boot reads it', () => {
    expect(natsConnectionName({ app: 'shop', role: undefined, host: 'h' })).toBe(
      'ultimate/shop/web/h',
    );
  });

  test('a separator inside a part cannot forge another part', () => {
    expect(natsConnectionName({ app: 'a/b c', role: 'sync', host: 'h/1' })).toBe(
      'ultimate/a-b-c/sync/h-1',
    );
  });

  test('by default the app is the installed service name, read at each call', () => {
    release = installTelemetry({ serviceName: 'billing' });
    expect(natsConnectionName()).toMatch(/^ultimate\/billing\/[a-z]+\/.+$/);
  });
});
