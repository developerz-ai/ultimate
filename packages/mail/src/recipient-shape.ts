// Whether an address is a mailbox at all: `local@domain`, bare or behind a display name. What a
// mail server answers 501 or 553 to, for good, and the next major refuses: `X_MAIL_ADDRESS_INVALID`.
// 33.x sends it and says so, once per process, wherever that one refuses: in production too, where a
// `replyTo` nobody can answer is delivered and no test ever sees the address a customer typed.

import { logger, renderCauseValue } from '@ultimat3/core';
import type { MailMessage } from './driver';
import type { EnvelopeAddressField } from './errors';

/** `local@domain`, bare or as the trailing `<…>` of a display form (`mime.ts` strips it the same). */
const MAILBOX = /^(?:[\s\S]*<)?(?:"[^"<>]+"|[^\s"<>@,;]+)@[^\s"<>@,;]+(?:>\s*)?$/;

/** Looser than `t.email` on purpose: a quoted local part and a bare host are both deliverable. */
export const isMailbox = (address: string): boolean => MAILBOX.test(address);

const recipientFix = (field: 'to' | 'cc' | 'bcc'): string =>
  `send(mail, data, { ${field === 'to' ? '' : 'to, '}${field}: ['a@x.test', 'b@x.test'], locale })   # one address an entry, and t.email on the field each comes from`;
const REPLY_TO_FIX =
  "send(mail, data, { to, replyTo: 'Support <support@x.test>', locale })   # one whole address, or no replyTo at all";
const SENDER_FIX =
  'MAIL_FROM="App <no-reply@yourdomain.test>"   # in .env.production — or smtpMailDriver({ url, from }) with the domain in from';

/** Said already. Bounded by what an app declares: a mail's id and a field, never an address. */
const said = new Set<string>();

/** The address is recipient data: `cause` names where it was given and never quotes it. */
function say(where: string, cause: string, fix: string): void {
  if (said.has(where)) return;
  said.add(where);
  logger.warn('fake.mail.recipient', { cause, fix });
}

/** Test seam: each is said again. */
export const resetRecipientWarnings = (): void => said.clear();

/** The addresses a transport is handed. `replyTo` is a header, which `send()` and the queue judge. */
const ENVELOPE = ['to', 'cc', 'bcc'] as const;
export const EVERY_ADDRESS = [...ENVELOPE, 'replyTo'] as const;

/** One line for each of `fields` holding an address that is no mailbox. */
export function warnNotMailbox(
  message: MailMessage,
  fields: readonly (typeof EVERY_ADDRESS)[number][] = ENVELOPE,
): void {
  for (const field of fields) {
    const value = message[field] ?? [];
    if ((typeof value === 'string' ? [value] : value).every(isMailbox)) continue;
    const now =
      field === 'replyTo'
        ? 'the mail is delivered and nobody can answer it'
        : 'most mail servers refuse it for good and the job dead-letters (X_MAIL_SEND_FAILED)';
    say(
      `${message.mailId} ${field}`,
      `mail ${renderCauseValue(message.mailId)} has a ${field} that is not one local@domain address: ${now}, and 34.0.0 refuses it at send() with X_MAIL_ADDRESS_INVALID`,
      field === 'replyTo' ? REPLY_TO_FIX : recipientFix(field),
    );
  }
}

/** The SMTP sender, at boot: every send of this driver carries it. */
export const warnSender = (): void =>
  say(
    'smtp sender',
    'MAIL_FROM, the from of the smtp driver, is not one local@domain address: 33.x sends with it, and 34.0.0 refuses every send with X_MAIL_ADDRESS_INVALID',
    SENDER_FIX,
  );

/** `assertEnvelopeAddress` let one through: a driver of the app's own, which knows no mail id here. */
export const warnEnvelopeAddress = (field: EnvelopeAddressField): void =>
  say(
    `assertEnvelopeAddress ${field}`,
    `assertEnvelopeAddress('${field}', address) took an address that is not one local@domain address, and 34.0.0 refuses it with X_MAIL_ADDRESS_INVALID`,
    field === 'sender' ? SENDER_FIX : recipientFix('to'),
  );
