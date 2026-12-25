// Everything the observed call read, as far as the process can see it: each statement, each dial, each
// disk asked and each cached value answered. What the tenant proof weighs A's own `x_users` row against.

import { subscribe } from '@ultimat3/core';
import { onDial } from './sealed-network';
import type { CallSources, SentRead } from './tenant-evidence';

export interface RoomSources {
  /** The observed call's reads since `clear()`. */
  seen(): CallSources;
  clear(): void;
  /** Releases the subscriptions; the bus's other subscribers are untouched. */
  off(): void;
}

/** Keeps what is read while `owns()` answers true. */
export function roomSources(owns: () => boolean): RoomSources {
  const statements: SentRead[] = [];
  const outside = new Set<string>();
  const lookups: { key: string; hit: boolean }[] = [];
  const asked = (event: { readonly payload: { readonly disk: string } }): void => {
    if (owns()) outside.add(`the disk ${JSON.stringify(event.payload.disk)}`);
  };
  const looked =
    (hit: boolean) =>
    ({ payload }: { readonly payload: { readonly tier: string; readonly key: string } }): void => {
      if (owns()) lookups.push({ key: `${payload.tier}\u0000${payload.key}`, hit });
    };
  const offs = [
    subscribe('db.statement', ({ payload }) => {
      if (!owns()) return;
      const { text, rows, attribution } = payload;
      statements.push({ text, rows, entity: attribution?.entity });
    }),
    onDial(() => {
      if (owns()) outside.add('a call out');
    }),
    subscribe('storage.get', asked),
    subscribe('storage.stat', asked),
    subscribe('storage.list', asked),
    subscribe('cache.hit', looked(true)),
    subscribe('cache.miss', looked(false)),
  ];
  return {
    seen: () => ({ statements: [...statements], outside: [...outside], lookups: [...lookups] }),
    clear: () => {
      statements.length = 0;
      outside.clear();
      lookups.length = 0;
    },
    off: () => {
      for (const off of offs) off();
    },
  };
}
