// What the in-process bus carries and a NATS server would not: a payload past `max_payload`, a subject
// its line protocol cannot spell, and a key kept for longer than its bucket keeps any. The heap has no
// such limit, so a suite was green on what production refuses, misroutes or loses. Said, never refused:
// one node needs no server.

import { isLocal, logger, renderCauseValue } from '@ultimat3/core';
import { POSITION_KEY_PREFIX } from './channel-position';
import { longestTtlMs } from './shared-ttl';

/** nats-server's default `max_payload`. An operator may raise it; nothing here can read that. */
const NATS_MAX_PAYLOAD = 1_048_576;

/** Whitespace ends a subject on the wire, a line break the whole command. */
const UNSPELLABLE = /[\s\0]/;

const PAYLOAD_FIX =
  'publish the id and let the reader fetch the rest, or raise max_payload in the NATS server config';
const SUBJECT_FIX =
  "encodeToken(value) from '@ultimat3/realtime/server' around each subject token your data fills";

/** What raises the limit of `key`'s bucket: a position's is its own, whatever the presence TTL says. */
const roomFor = (key: string, asked: number): string =>
  key.startsWith(POSITION_KEY_PREFIX)
    ? `a max_age of ${String(asked)} ms or more on the bucket NATS_RETAINED_KV_BUCKET names`
    : `presenceTtlMs: ${String(asked)} where the bus is built, and a max_age no lower on a bucket that is there already`;

const ttlFix = (key: string, asked: number, longest: number): string =>
  `ask for ${String(longest)} ms at most and write the key again before they end, or make the bucket for more: ${roomFor(key, asked)}`;

/** UTF-8 bytes past the limit, measured only when the text is long enough to reach it. */
function oversize(payload: string): number | undefined {
  if (payload.length * 3 <= NATS_MAX_PAYLOAD) return undefined;
  const bytes = Buffer.byteLength(payload);
  return bytes > NATS_MAX_PAYLOAD ? bytes : undefined;
}

/** One bus's word on what it carried, each fault once: a fanout publishes thousands of messages. */
export class PortableBus {
  readonly #said = new Set<string>();
  readonly #presenceTtlMs: number;

  constructor(presenceTtlMs: number) {
    this.#presenceTtlMs = presenceTtlMs;
  }

  /** A write to the shared set. The rule is the one `NatsKvSet` refuses by, of the buckets a boot makes. */
  checkTtl(key: string, ttlMs: number): void {
    const longest = longestTtlMs(key, this.#presenceTtlMs);
    if (ttlMs <= longest) return;
    this.#say('fake.realtime.ttl', ttlFix(key, ttlMs, longest), () => {
      const under = renderCauseValue(key);
      return `the in-process bus keeps ${under} for the ${String(ttlMs)} ms asked: the NATS bucket this boot makes keeps the key for ${String(longest)} ms at most, and refuses the write with X_TRANSPORT_PROTOCOL`;
    });
  }

  check(subject: string, payload: string): void {
    const bytes = oversize(payload);
    if (bytes !== undefined) {
      this.#say('fake.realtime.payload', PAYLOAD_FIX, () => {
        const under = renderCauseValue(subject);
        return `the in-process bus carried ${String(bytes)} bytes under ${under}: a NATS server refuses a message past max_payload (1 MiB by default) with X_TRANSPORT_UNAVAILABLE`;
      });
    }
    const tokens = subject.split('.');
    const bad = tokens.findIndex((token) => token === '' || UNSPELLABLE.test(token));
    if (bad === -1) return;
    this.#say('fake.realtime.subject', SUBJECT_FIX, () => {
      const after = renderCauseValue(tokens.slice(0, bad).join('.'));
      const what = tokens[bad] === '' ? 'is empty' : 'holds whitespace';
      return `the in-process bus delivered a subject whose token after ${after} ${what}: NATS delivers that to another subject or to nobody, and a line break in it drops the connection`;
    });
  }

  #say(event: string, fix: string, cause: () => string): void {
    if (this.#said.has(event) || !isLocal({ fallback: 'production' })) return;
    this.#said.add(event);
    logger.warn(event, { cause: cause(), fix });
  }
}
