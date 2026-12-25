// Whether a recipient is a mailbox at all: `local@domain`, bare or behind a display name. What a
// mail server answers 501 or 553 to, for good — asked by `addressRefusal`, before any driver.

/** `local@domain`, bare or as the trailing `<…>` of a display form (`mime.ts` strips it the same). */
const MAILBOX = /^(?:[\s\S]*<)?(?:"[^"<>]+"|[^\s"<>@,;]+)@[^\s"<>@,;]+(?:>\s*)?$/;

/** Looser than `t.email` on purpose: a quoted local part and a bare host are both deliverable. */
export const isMailbox = (address: string): boolean => MAILBOX.test(address);
