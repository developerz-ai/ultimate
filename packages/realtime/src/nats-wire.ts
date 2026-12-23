// What one NATS connection can carry, asked before a byte is written. A server that dislikes a line
// hangs up on the whole connection, and a subscription is sent again on every reconnect: one bad
// subject was a node with no live updates, for every tenant, for as long as it was held.

import { TransportPayloadError, TransportProtocolError } from './errors';
import { encodeToken } from './nats-kv';

/**
 * A subject's most bytes. nats-server reads at most `max_control_line` (4 KiB unless its operator
 * says otherwise, and it does not advertise it): the subject, a reply inbox and two sizes.
 */
export const MAX_SUBJECT_BYTES = 3_900;

/** Whitespace ends a subject on the wire, and a line break the command: what follows is a new one. */
const UNSPELLABLE = /[\s\p{Cc}]/u;

const PLAIN = /^[\w-]+(?:\.[\w-]+)*$/;

/** A uuid is 36 characters. Past this a part is somebody's text, and all of them must fit a line. */
const MAX_TOKEN = 256;

/** A `~` is in no plain name and no base64url one, so a digest is never another value's token. */
const digest = (token: string): string =>
  `~${new Bun.CryptoHasher('sha256').update(token).digest('base64url')}`;

/**
 * Data as part of a subject. What a uuid, a slug, a nanoid or a dotted name spells travels as it
 * always has; anything else is one base64url token, and one past `MAX_TOKEN` is its digest: nobody
 * reads a value back off a subject, and a tenant id of 3,900 characters was refused on every run,
 * with every other tenant's changes waiting behind it. The one encoder for it: a presence key is
 * `encodeToken` outright, because it is decoded again.
 */
export function subjectToken(text: string): string {
  if (text === '') return '_';
  const token = PLAIN.test(text) ? text : encodeToken(text);
  return token.length > MAX_TOKEN ? digest(token) : token;
}

const encoder = new TextEncoder();

/** Refused: a subject this connection cannot survive, or could only lose. Never spelled out whole. */
export function assertSubject(subject: string): void {
  const bytes = subject.length * 3 > MAX_SUBJECT_BYTES ? encoder.encode(subject).length : 0;
  const problem =
    bytes > MAX_SUBJECT_BYTES
      ? `is ${bytes} bytes, over the ${MAX_SUBJECT_BYTES} a nats-server's control line has room for`
      : UNSPELLABLE.test(subject)
        ? 'holds whitespace or a control character, which ends it on the wire'
        : subject.split('.').includes('')
          ? 'has an empty token'
          : undefined;
  if (problem === undefined) return;
  const shown = JSON.stringify(subject.length > 80 ? `${subject.slice(0, 80)}…` : subject);
  throw new TransportProtocolError({
    transport: 'nats',
    stage: 'subject',
    detail: `${shown} ${problem}`,
    fix: "encodeToken(value) from '@ultimat3/realtime/server'   # around each part of the subject your data fills, and an id in it rather than a text",
  });
}

/** Refused: a message over what this server advertised. `limit` unknown is the server's to say. */
export function assertPayload(subject: string, bytes: number, limit: number | undefined): void {
  if (limit === undefined || bytes <= limit) return;
  throw new TransportPayloadError({
    transport: 'nats',
    subject: subject.slice(0, 120),
    bytes,
    limit,
  });
}
