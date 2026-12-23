// Whether a recipient is a mailbox at all: `local@domain`, bare or behind a display name. What a
// mail server answers 501 or 553 to, for good — asked by the memory driver, which keeps anything.

import { isLocal, logger, renderCauseValue } from '@ultimat3/core';

/** `local@domain`, bare or as the trailing `<…>` of a display form (`mime.ts` strips it the same). */
const MAILBOX = /^(?:[^<>]*<)?(?:"[^"]+"|[^\s"<>@,;]+)@[^\s"<>@,;]+(?:>\s*)?$/;

/** Looser than `t.email` on purpose: a quoted local part and a bare host are both deliverable. */
export const isMailbox = (address: string): boolean => MAILBOX.test(address);

/** One driver's word on what it kept, once per mail. The address is recipient data: never quoted. */
export function recipientWarnings(): (mailId: string, recipients: readonly string[]) => void {
  const said = new Set<string>();
  return (mailId, recipients) => {
    if (said.has(mailId) || recipients.every(isMailbox)) return;
    if (!isLocal({ fallback: 'production' })) return;
    said.add(mailId);
    logger.warn('fake.mail.recipient', {
      cause: `the memory driver kept mail ${renderCauseValue(mailId)} for a recipient that is not one address: a mail server refuses it for good and the job dead-letters (X_MAIL_SEND_FAILED)`,
      fix: "send(mail, data, { to: ['a@x.test', 'b@x.test'], locale })   # one address an entry, and t.email on the field each comes from",
    });
  };
}
