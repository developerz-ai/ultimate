// Single responsibility: the framework's ONE keyed hash. Every HMAC a package takes — a webhook
// signature, a cursor, an OAuth cookie, a TOTP code, a keyed fingerprint — goes through `hmac()`,
// so a defect in the primitive under it is fixed in one file. `bun run keyed-hasher` refuses a
// keyed `new Bun.CryptoHasher(alg, key)` anywhere else (`X_KEYED_HASHER_OUTSIDE_CORE`).

/** The two a caller needs: SHA-1 for TOTP (RFC 6238 requires it), SHA-256 for everything else. */
export type HmacAlgorithm = 'sha1' | 'sha256';

/** A string is its UTF-8 bytes, exactly as `Bun.CryptoHasher#update(string)` read it. */
export type HmacInput = string | Uint8Array;

export type HmacEncoding = 'hex' | 'base64' | 'base64url';

/**
 * HMAC of `data` under `key`. A LIST is the MAC over the parts' concatenation, so a canonical
 * string and a raw body are fed without joining them through a decoder. With an `encoding` the
 * digest is text; without one it is a fresh `Uint8Array` the caller owns.
 */
export function hmac(
  algorithm: HmacAlgorithm,
  key: HmacInput,
  data: HmacInput | readonly HmacInput[],
): Uint8Array;
export function hmac(
  algorithm: HmacAlgorithm,
  key: HmacInput,
  data: HmacInput | readonly HmacInput[],
  encoding: HmacEncoding,
): string;
export function hmac(
  algorithm: HmacAlgorithm,
  key: HmacInput,
  data: HmacInput | readonly HmacInput[],
  encoding?: HmacEncoding,
): Uint8Array | string {
  const mac = new Bun.CryptoHasher(algorithm, key);
  if (typeof data === 'string' || data instanceof Uint8Array) mac.update(data);
  else for (const part of data) mac.update(part);
  return encoding === undefined ? new Uint8Array(mac.digest()) : mac.digest(encoding);
}
