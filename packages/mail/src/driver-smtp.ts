// Single responsibility: the SMTP transport as a `MailDriver` — parse `SMTP_URL` once at boot,
// render the envelope to MIME, and run one conversation per message over one connection. The
// protocol lives in `smtp-client.ts` and the socket in `smtp-socket.ts`; this file wires them.

import {
  type Clock,
  ConfigInvalidError,
  finiteCount,
  isUltimateError,
  liveClock,
  nanoid,
  renderFixShellArg,
  renderThrowable,
} from '@ultimat3/core';
import type { SendResult } from './driver';
import { envelopeRecipients, type MailDriver, type MailMessage, resultFor } from './driver';
import { addressRefusal } from './envelope-address';
import { sendFailed } from './errors';
import { mailMessageIdToken } from './idempotency';
import { addressDomain, buildMimeMessage } from './mime';
import { isMailbox, warnNotMailbox, warnSender } from './recipient-shape';
import { type RetainMimeOptions, resolveRetainMime, withRetainedMime } from './retain-mime';
import {
  type SmtpConnector,
  type SmtpSessionOptions,
  type SmtpTarget,
  smtpDeliver,
} from './smtp-client';
import { bunSmtpStream } from './smtp-socket';

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_POOL_SIZE = 4;
const IMPLICIT_TLS_PORT = 465;
const SUBMISSION_PORT = 587;

export interface SmtpDriverOptions {
  /** `smtps://user:pass@host:465`. Read from `SMTP_URL`, never hardcoded. */
  readonly url: string;
  /** `Postly <no-reply@postly.test>`. Also the envelope sender and the Message-ID domain. */
  readonly from: string;
  /** Max connections open at once. A burst of sends queues instead of opening one socket each. */
  readonly poolSize?: number | undefined;
  /** Deadline for any single read or write. Default 30s. */
  readonly timeoutMs?: number | undefined;
  /** The `EHLO` name. Defaults to the from address's domain, which is what SPF checks anyway. */
  readonly clientName?: string | undefined;
  /** Speak to a server that offers no STARTTLS. Off by default: mail and password in the clear. */
  readonly allowInsecure?: boolean | undefined;
  /**
   * PEM root certificate(s) the server's certificate is verified against, IN PLACE of the system
   * roots — a relay behind a private CA. Verification stays on; unset, the system roots decide.
   */
  readonly ca?: string | undefined;
  readonly clock?: Clock | undefined;
  /** Keep the exact MIME of every accepted send on `SendResult.mime` and hand it to `onRetained`. */
  readonly retainMime?: RetainMimeOptions | undefined;
  /** Injected in tests; production dials with `Bun.connect`. */
  readonly connect?: SmtpConnector | undefined;
}

interface SmtpUrl {
  readonly host: string;
  readonly port: number;
  readonly tls: boolean;
  readonly user?: string | undefined;
  readonly password?: string | undefined;
}

/** `smtps://` is implicit TLS on 465; `smtp://` starts in the clear and upgrades with STARTTLS. */
function parseSmtpUrl(raw: string): SmtpUrl {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigInvalidError({
      cause: 'SMTP_URL is not a URL',
      fix: 'SMTP_URL="smtps://user:pass@host:465"   # implicit TLS — or smtp://host:587 for STARTTLS',
    });
  }
  if (url.protocol !== 'smtp:' && url.protocol !== 'smtps:') {
    throw new ConfigInvalidError({
      cause: `SMTP_URL uses the "${url.protocol}" scheme, which is not an SMTP one`,
      fix: 'SMTP_URL="smtps://user:pass@host:465"   # implicit TLS — or smtp://host:587 for STARTTLS',
    });
  }
  if (url.hostname === '') {
    throw new ConfigInvalidError({
      cause: 'SMTP_URL names no host',
      fix: 'SMTP_URL="smtps://user:pass@host:465"   # implicit TLS — or smtp://host:587 for STARTTLS',
    });
  }
  const tls = url.protocol === 'smtps:';
  return {
    host: url.hostname,
    port: url.port === '' ? (tls ? IMPLICIT_TLS_PORT : SUBMISSION_PORT) : Number(url.port),
    tls,
    // Credentials are percent-encoded in a URL; a password with `@` or `/` is otherwise unusable.
    ...(url.username === '' ? {} : { user: decodedCredential('user', url.username) }),
    ...(url.password === '' ? {} : { password: decodedCredential('password', url.password) }),
  };
}

/**
 * `decodeURIComponent` throws a bare `URIError` for a `%` that starts no escape, which escaped
 * `smtpMailDriver` as the one SMTP_URL mistake that was not a config error. The value is a
 * credential, so neither the cause nor the fix ever carries it.
 */
function decodedCredential(part: 'user' | 'password', raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new ConfigInvalidError({
      cause: `the SMTP_URL ${part} holds a "%" that starts no percent-escape, so it cannot be decoded`,
      // `prompt`, so the credential reaches neither shell history nor this message.
      fix: `bun -e 'console.log(encodeURIComponent(prompt("${renderFixShellArg(part, 'value')}:") ?? ""))'   # percent-encodes the ${part}: put the output in SMTP_URL`,
      meta: { part },
    });
  }
}

/**
 * `poolSize: 0` is the one config mistake this driver could not report: the limiter would park
 * every send on a slot that is never handed out, with no deadline on the wait, so the job would
 * neither fail nor retry and the worker slot would be gone until the process restarted. A silent
 * deadlock is worse than any error, so this fails at construction like every other bad value.
 */
function resolvePoolSize(poolSize: number | undefined): number {
  if (poolSize === undefined) return DEFAULT_POOL_SIZE;
  if (!Number.isInteger(poolSize) || poolSize < 1) {
    throw new ConfigInvalidError({
      cause: `the smtp driver was configured with poolSize: ${poolSize}, which opens no connection`,
      fix: `smtpMailDriver({ url, from, poolSize: 1 })   // a whole number >= 1, or drop it for ${DEFAULT_POOL_SIZE}; selectMailDriver(env) reads MAIL_POOL_SIZE`,
      meta: { poolSize },
    });
  }
  return poolSize;
}

/** At most `size` conversations at a time — the honest meaning of `poolSize` for one-shot sends. */
function createLimiter(size: number): (run: () => Promise<SendResult>) => Promise<SendResult> {
  const waiting: (() => void)[] = [];
  let active = 0;
  // The slot is handed straight to the next waiter rather than freed and re-taken, so the count
  // is never momentarily wrong: "free it, then let whoever wakes first claim it" only holds while
  // nothing can run between the two, which is a scheduling detail, not an invariant.
  const release = (): void => {
    const next = waiting.shift();
    if (next === undefined) active -= 1;
    else next();
  };
  return async (run) => {
    if (active >= size) await new Promise<void>((resolve) => waiting.push(resolve));
    else active += 1;
    try {
      return await run();
    } finally {
      release();
    }
  };
}

export function smtpMailDriver(options: SmtpDriverOptions): MailDriver {
  const target = parseSmtpUrl(options.url);
  if (options.from.trim() === '') {
    throw new ConfigInvalidError({
      cause: 'the smtp driver was configured without a from address',
      fix: "smtpMailDriver({ url, from: 'App <no-reply@yourdomain.test>' })   // an address the SMTP server will relay for; selectMailDriver(env) reads MAIL_FROM",
    });
  }
  if (addressRefusal(options.from) === undefined && !isMailbox(options.from)) warnSender();
  const connect = options.connect ?? bunSmtpStream;
  // Refused where `poolSize` already is. The deadline reaches `setTimeout(fn, timeoutMs)` in the
  // conversation and in the socket, and `setTimeout(fn, NaN)` is `setTimeout(fn, 0)` — so a
  // non-finite deadline does not disable itself, it fires on the next tick and every send fails
  // "the server sent nothing for NaNms". `0` is the same failure spelled deliberately.
  const timeoutMs = finiteCount(
    'smtpMailDriver',
    'timeoutMs',
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    1,
  );
  const limit = createLimiter(resolvePoolSize(options.poolSize));
  const retain = resolveRetainMime('smtpMailDriver', options.retainMime);
  const session: SmtpSessionOptions = {
    clientName: options.clientName ?? addressDomain(options.from),
    secure: target.tls,
    allowInsecure: options.allowInsecure ?? false,
    timeoutMs,
    ...(target.user === undefined ? {} : { user: target.user }),
    ...(target.password === undefined ? {} : { password: target.password }),
  };
  const dial: SmtpTarget = {
    host: target.host,
    port: target.port,
    tls: target.tls,
    timeoutMs,
    ...(options.ca === undefined ? {} : { ca: options.ca }),
  };
  // `smtps://` is encrypted from the first byte; a submission port has to be told to upgrade, or
  // the probe named in the fix lines below opens a socket and then waits forever for a handshake.
  // Screened once: both probe fixes below splice it, and a fix is pasted into a shell.
  const endpoint = renderFixShellArg(`${target.host}:${String(target.port)}`, '<SMTP host>:<port>');

  return {
    name: 'smtp',
    send: (message: MailMessage): Promise<SendResult> => limit(() => deliver(message)),
  };

  async function deliver(message: MailMessage): Promise<SendResult> {
    // The Message-ID is the id the recipient's mailbox shows, so it is also the id we report: an
    // SMTP `250` carries no identifier a caller could correlate with anything.
    //
    // It is CONTENT-DERIVED, so every attempt of one send presents the same one. A `nanoid` here
    // made a retry after a timeout past `DATA` a second, unrelated email — the case
    // `SendResult.idempotencyKey` claims is one message, and the case Resend's `Idempotency-Key`
    // header has always covered. It is a one-way digest and not the key itself, which is what
    // answers the objection the key raises: the key holds the recipient list, blind ones included,
    // and this header is visible to all of them.
    const messageId = `<${message.mailId}.${mailMessageIdToken(message)}@${addressDomain(options.from)}>`;
    const data = buildMimeMessage(message, {
      from: options.from,
      messageId,
      date: (options.clock ?? liveClock).now(),
      boundary: `x-ultimate-${nanoid(20)}`,
    });

    const stream = await connect(dial).catch((error: unknown) => {
      throw sendFailed({
        driver: 'smtp',
        stage: 'connect',
        detail: `${target.host}:${target.port}, from SMTP_URL in .env — ${messageOf(error)}`,
        retryable: true,
        fix: target.tls
          ? `openssl s_client -connect ${endpoint}`
          : `openssl s_client -starttls smtp -connect ${endpoint}`,
      });
    });

    try {
      await smtpDeliver(
        stream,
        // Display forms in either half are normalised by `smtpDeliver` itself, which is the module
        // that writes the command line — never here, where a second copy of the rule would drift.
        { from: options.from, recipients: envelopeRecipients(message), data },
        session,
      );
    } catch (error) {
      // A framework error already names its stage; anything else (a socket reset mid-DATA) would
      // otherwise escape as a bare Error and lose the code the queue's dead-letter view reads.
      if (isUltimateError(error)) throw error;
      throw sendFailed({
        driver: 'smtp',
        stage: 'data',
        detail: `${messageOf(error)} — the mail log on ${target.host} records why it dropped this`,
        retryable: true,
        fix: target.tls
          ? `openssl s_client -crlf -connect ${endpoint}`
          : `openssl s_client -crlf -starttls smtp -connect ${endpoint}`,
      });
    } finally {
      stream.close();
    }
    // Past the try on purpose: the server took the message, so nothing from here on may be
    // reported as a send failure — a retry of an accepted send is a second email.
    warnNotMailbox(message);
    return withRetainedMime(retain, resultFor('smtp', message, messageId), message.mailId, data);
  }
}

/**
 * `renderThrowable`, never `instanceof` + `.message` or `String(value)`: both RUN code on the
 * caught value — a prototype read and a `toString` — and a throw here would escape the `catch`
 * that exists to keep `X_MAIL_SEND_FAILED` on a dropped connection.
 */
function messageOf(error: unknown): string {
  return renderThrowable(error);
}
