// Single responsibility: the messages the in-memory broker (`nats-fake.ts`) answers with, shaped as
// the `nats` library hands them over — a numeric status, and headers read whatever their case.

import type { NatsHeaders, NatsMessage } from './nats-client';

const encoder = new TextEncoder();

export const STATUS_OK = 0;

export const lowercased = (headers: NatsHeaders | undefined): ReadonlyMap<string, string> => {
  const map = new Map<string, string>();
  for (const [name, value] of headers ?? []) map.set(name.toLowerCase(), value);
  return map;
};

/** `headers` must already be lowercase-keyed: `header()` is case-insensitive by lowering the ask. */
export const message = (
  subject: string,
  payload: Uint8Array,
  status: number,
  headers: ReadonlyMap<string, string>,
): NatsMessage => ({
  subject,
  payload,
  status,
  header: (name: string) => headers.get(name.toLowerCase()),
});

export const json = (subject: string, body: unknown): NatsMessage =>
  message(subject, encoder.encode(JSON.stringify(body)), STATUS_OK, new Map());

/** The whole seconds a `Nats-TTL` asks for, none when the write has none, `invalid` as the server judges it. */
export function messageTtlSeconds(header: string | undefined): number | 'invalid' | undefined {
  if (header === undefined) return undefined;
  return /^[1-9]\d*$/.test(header) ? Number(header) : 'invalid';
}
