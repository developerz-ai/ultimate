// Single responsibility: the transport seam. One `MailDriver` interface, the two local
// implementations (memory + log), and a module-level ambient driver so `send()` never knows which
// one is installed.
//
// The two production transports live in `driver-smtp.ts` and `driver-resend.ts`; swapping one for
// the other is an `app.config.ts` line and zero template changes.

import {
  type Clock,
  type Environment,
  liveClock,
  nanoid,
  logger as rootLogger,
} from '@ultimat3/core';
import { adapterSlot } from '@ultimat3/core/adapter';
import { driverUnavailable, mailCredentialMissing } from './errors';
import { mailIdempotencyKey, mailMessageIdToken } from './idempotency';
import { recipientWarnings } from './recipient-shape';
import type { RetainedMime } from './retain-mime';

/** The rendered envelope. Everything a transport needs; nothing it does not. */
export interface MailMessage {
  readonly mailId: string;
  readonly to: readonly string[];
  readonly subject: string;
  readonly html: string;
  readonly text: string;
  readonly locale: string;
  readonly tz: string;
  readonly replyTo?: string | undefined;
  readonly cc?: readonly string[] | undefined;
  readonly bcc?: readonly string[] | undefined;
  readonly unsubscribeUrl?: string | undefined;
  /**
   * Absent means `true` — one-click, what Gmail and Yahoo require of bulk senders, and the
   * supported path: the url is a page whose `GET` confirms and whose `POST` unsubscribes
   * (`defineRoute({ post: '<action>' })` in `@ultimat3/render`). `false` drops
   * `List-Unsubscribe-Post` and keeps the GET-only `List-Unsubscribe`, for a url that cannot yet
   * honour RFC 8058's promise that a POST to it unsubscribes.
   */
  readonly unsubscribeOneClick?: boolean | undefined;
  readonly idempotencyKey?: string | undefined;
}

export interface SendResult {
  /** Provider message id, or a local id for the memory/log drivers. */
  readonly id: string;
  readonly driver: string;
  readonly accepted: readonly string[];
  /** True when the message was handed to the queue instead of a transport. */
  readonly queued: boolean;
  readonly idempotencyKey: string;
  /**
   * The exact MIME this process handed the provider — present only on a transport that builds it
   * (SMTP, SES) constructed with `retainMime`. Bounded: over the cap only the digest is kept.
   */
  readonly mime?: RetainedMime | undefined;
}

export interface MailDriver {
  readonly name: string;
  send(message: MailMessage): Promise<SendResult>;
}

/**
 * RFC 8058 one-click unsubscribe. Gmail and Yahoo require it for bulk senders and
 * reward it for transactional ones, so it is computed here rather than per driver. The `-Post`
 * line is a promise that a POST to the URL unsubscribes, so `unsubscribeOneClick: false` omits it —
 * and so does any address but an `https:` one: RFC 8058 §3.1 defines no other to POST to.
 */
export function messageHeaders(message: MailMessage): Readonly<Record<string, string>> {
  const headers: Record<string, string> = { 'Auto-Submitted': 'auto-generated' };
  if (message.replyTo !== undefined) headers['Reply-To'] = message.replyTo;
  if (message.unsubscribeUrl !== undefined) {
    const target = unsubscribeTarget(message.unsubscribeUrl);
    headers['List-Unsubscribe'] = `<${target}>`;
    if (message.unsubscribeOneClick !== false && /^https:/i.test(target)) {
      headers['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click';
    }
  }
  return headers;
}

/**
 * The url as the WHATWG serialiser writes it: host as punycode, path, query and fragment
 * percent-encoded — 7-bit, and with no bare `>` to close the angle bracket early. It went out as
 * written, so a non-ASCII url was raw 8-bit octets in a header. A url holding a control character
 * is copied through UNTOUCHED: the serialiser silently drops CR, LF and tab, and a header break is
 * refused by the CR/LF gate, never stripped into a different url. `send()` and the queue schema
 * refuse an unparseable url first; a hand-built one is copied through and stays the caller's.
 */
function unsubscribeTarget(url: string): string {
  if (CONTROL.test(url)) return url;
  return URL.parse(url)?.href ?? url;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: the control range IS the rule.
const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * Every address the envelope is delivered to. `Bcc` is one of them and never a header —
 * an SMTP `RCPT TO` carries it, and putting it in the message would leak the blind list.
 */
export function envelopeRecipients(message: MailMessage): readonly string[] {
  return [...message.to, ...(message.cc ?? []), ...(message.bcc ?? [])];
}

/** The shared `SendResult` shape, so a transport reports acceptance identically to every other. */
export function resultFor(driver: string, message: MailMessage, id: string): SendResult {
  return {
    id,
    driver,
    accepted: envelopeRecipients(message),
    queued: false,
    // The content-derived key, not the provider's id: it is the same across every attempt of the
    // same send, which is what a caller deduping its own retries needs it to be.
    idempotencyKey: mailIdempotencyKey(message),
  };
}

export interface SentMail {
  readonly at: Date;
  readonly message: MailMessage;
  readonly result: SendResult;
}

/**
 * Dev + test driver. Retains every message it accepts and exposes them, which is what the
 * `/_x` mail panel reads to show the last mails rendered by the running app — a real inbox
 * is not part of the local loop.
 */
export interface MemoryMailDriver extends MailDriver {
  readonly name: 'memory';
  readonly sent: readonly SentMail[];
  /** Newest first, so the panel and assertions do not index backwards. */
  outbox(): readonly SentMail[];
  lastTo(address: string): SentMail | undefined;
  clear(): void;
}

/**
 * The same `{ clock }` shape `@ultimat3/jobs`' `memoryJobDriver` takes, deliberately: two
 * in-memory drivers named the same thing in one test file may not want two spellings of "freeze
 * time". An options object rather than a positional argument so the next seam is additive.
 */
export interface MemoryMailDriverOptions {
  readonly clock?: Clock;
}

/**
 * `at` comes from the clock, never from `new Date()`. `SentMail.at` is what `outbox()` and the
 * `/_x` panel ORDER on, so a suite asserting which message is newest could only race the wall
 * clock — two sends inside one millisecond tie, and nothing could state the intended order.
 */
export function memoryMailDriver(options: MemoryMailDriverOptions = {}): MemoryMailDriver {
  const sent: SentMail[] = [];
  const warnRecipients = recipientWarnings();
  return {
    name: 'memory',
    sent,
    send(message: MailMessage): Promise<SendResult> {
      const result = resultFor('memory', message, `mem_${nanoid(12)}`);
      warnRecipients(message.mailId, result.accepted);
      sent.push({ at: (options.clock ?? liveClock).now(), message, result });
      return Promise.resolve(result);
    },
    outbox: () => [...sent].reverse(),
    lastTo: (address) => [...sent].reverse().find((entry) => entry.message.to.includes(address)),
    clear: () => {
      sent.length = 0;
    },
  };
}

/**
 * Whether this driver caught the message instead of sending it. A host asks before reading
 * `outbox()` — the `/_x` mail panel exists only when nothing was actually delivered, and a real
 * transport has no record to show. Every member the interface promises is checked, not just the
 * one a caller happens to reach first: the predicate hands back a `MemoryMailDriver`, so a
 * look-alike that passed on `name` + `outbox()` alone would make `sent`, `lastTo()` and `clear()`
 * a compile-time promise the object cannot keep.
 */
export function isMemoryDriver(driver: MailDriver): driver is MemoryMailDriver {
  if (driver.name !== 'memory') return false;
  const candidate = driver as MemoryMailDriver;
  return (
    Array.isArray(candidate.sent) &&
    typeof candidate.outbox === 'function' &&
    typeof candidate.lastTo === 'function' &&
    typeof candidate.clear === 'function'
  );
}

export const UNCONFIGURED_DRIVER_NAME = 'unconfigured';

/**
 * What a deployment outside development gets when it configured no transport. It is a driver and
 * not a boot refusal so an app that sends no mail still deploys; it refuses on the send so an app
 * that does sends nothing silently. The memory driver in that position answered `accepted` for
 * every message — a password reset reported as delivered, with no error anywhere to find it by.
 */
export function unconfiguredMailDriver(environment: Environment): MailDriver {
  return {
    name: UNCONFIGURED_DRIVER_NAME,
    // Rejected rather than thrown: `send()` and `sendMailJob` both await this, and a synchronous
    // throw from a method typed as returning a promise escapes the caller's own error path.
    send: (): Promise<SendResult> => Promise.reject(mailCredentialMissing(environment)),
  };
}

/** Whether this process will refuse every send. A host prints a different boot line for it. */
export function isUnconfiguredDriver(driver: MailDriver): boolean {
  return driver.name === UNCONFIGURED_DRIVER_NAME;
}

/**
 * Structured log line per message through core's `logger` — the default for a worker that
 * has no credentials yet. Bodies are never logged; a mail body is user data.
 *
 * `to` is a COUNT and the correlation handle is the message-id TOKEN, not the idempotency key —
 * and the second half is the one that was wrong. `mailIdempotencyKey` is
 * `mail:<id>:<recipients joined>:<digest>`, so logging it put the `to` addresses in the line in
 * plaintext, one field after the count that exists to keep them out, against
 * `packages/mail/CLAUDE.md`'s "Recipient addresses stay out of logs". `mailMessageIdToken` is the
 * framework's existing spelling for the same key digested — it was written for exactly this
 * reason and says so — and it correlates just as well, because it is stable per message.
 */
export function logMailDriver(logger = rootLogger): MailDriver {
  return {
    name: 'log',
    send(message: MailMessage): Promise<SendResult> {
      const result = resultFor('log', message, `log_${nanoid(12)}`);
      // info: the log driver delivers BY logging: this line is the message the developer reads instead of an inbox.
      logger.info('mail.send', {
        mailId: message.mailId,
        to: message.to.length,
        subject: message.subject,
        locale: message.locale,
        idempotencyToken: mailMessageIdToken(message),
      });
      return Promise.resolve(result);
    },
  };
}

/** The installed driver: a stack, so boots and tests release in any order (`adapterSlot`). */
const slot = adapterSlot<MailDriver | undefined>(() => undefined);

/**
 * The boot's installer (its release removes THIS install only, in any order — `adapterSlot`), on `@ultimat3/mail/adapter` and never the `.` barrel: the boot selects from
 * the environment (`selectMailDriver`), and an app swaps it with `mail:` in `apps/<app>/runtime.ts`.
 * One per process, like the job driver.
 */
export function installMailDriver(driver: MailDriver): () => void {
  return slot.install(driver);
}

export function tryMailDriver(): MailDriver | undefined {
  return slot.current();
}

/** Throws `X_MAIL_DRIVER_UNAVAILABLE` rather than silently dropping mail on the floor. */
export function mailDriver(): MailDriver {
  const driver = slot.current();
  if (driver === undefined) throw driverUnavailable('no mail driver was installed');
  return driver;
}

export function resetMailDriver(): void {
  slot.reset();
}
