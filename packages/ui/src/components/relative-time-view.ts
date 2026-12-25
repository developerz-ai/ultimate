// Pure core behind <RelativeTime>: `@ultimat3/time`'s `formatRelative` over what a component may be
// handed. The caller supplies `now`, so output is deterministic in tests and identical between the
// server render and the client hydrate.

import { formatRelative, type TimeZone } from '@ultimat3/time';
import { type TimeInput, toInstant } from './date-time-view';

export interface RelativeTimeOptions {
  value: TimeInput;
  locale: string;
  /** From a day apart the distance is counted on this zone's calendar. */
  timeZone: TimeZone;
  /** Defaults to the current instant. Pass it explicitly for SSR parity. */
  now?: TimeInput | undefined;
  numeric?: 'always' | 'auto' | undefined;
}

export const relativeTimeText = (options: RelativeTimeOptions): string =>
  formatRelative(toInstant(options.value), {
    locale: options.locale,
    zone: options.timeZone,
    now: toInstant(options.now ?? Date.now()),
    ...(options.numeric === undefined ? {} : { numeric: options.numeric }),
  });
