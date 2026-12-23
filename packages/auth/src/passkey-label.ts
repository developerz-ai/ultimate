// Single responsibility: a passkey's label — the name its owner gives it ("Work laptop") so a list of
// several can be told apart and the right one removed. One reader for every label written
// (`passkeyLabel`), and `renamePasskey`, the owner-scoped rename — right after `register`, or later.

import type { PasskeyCredential } from './adapter';
import type { Auth } from './auth';
import { displayName } from './display-name';
import { PASSKEY_LABEL_MAX, passkeyLabelInvalid, passkeyRenameUnsupported } from './passkey-errors';

/** The label as stored: `displayName`'s rule, and `X_PASSKEY_LABEL_INVALID` past it. */
export const passkeyLabel = (label: string | null | undefined): string | null =>
  displayName(label, PASSKEY_LABEL_MAX, passkeyLabelInvalid);

/**
 * Renames one of `userId`'s passkeys; `label: null` clears it. Answers the updated credential, or
 * `null` when no passkey of that user has the id — another user's included, exactly as
 * `deletePasskey` answers `false` for it. The app wraps it in its own action, as it wraps
 * `passkeyLogin`'s ceremonies, with the signed-in user's id.
 */
export async function renamePasskey(
  auth: Auth,
  input: { readonly userId: string; readonly id: string; readonly label: string | null },
): Promise<PasskeyCredential | null> {
  const rename = auth.adapter.renamePasskey;
  if (rename === undefined) throw passkeyRenameUnsupported(auth.adapter.name);
  return await rename.call(auth.adapter, input.userId, input.id, passkeyLabel(input.label));
}
