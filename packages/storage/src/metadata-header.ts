// Single responsibility: the metadata s3 can carry, stated once. S3 sends each field as an
// `x-amz-meta-*` header, so `driver-s3-lock.ts` refuses the rest; the local and memory disks keep it,
// and say so where a test or `x dev` runs, or a suite is green on a `put()` production refuses.

import { describeValue, isLocal, logger } from '@ultimat3/core';

/** Printable ASCII: what one HTTP header value may carry, on the way in and on the way out. */
export const HEADER_VALUE = /^[\x20-\x7e]*$/;

/** RFC 9110 `token` — the only bytes an `x-amz-meta-<name>` header name may carry. */
const HEADER_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

export const METADATA_FIX =
  'name each field with letters, digits and hyphens, and keep values printable ASCII — encodeURIComponent(value) anything else';

/**
 * The first field no header can carry. A value is the app's data, so it is described and never
 * quoted; a name that is a token is an identifier, and the one thing that finds the line to edit.
 */
export function unsendableField(
  metadata: Readonly<Record<string, string>> | undefined,
): { readonly name: string; readonly described: string } | undefined {
  for (const [name, value] of Object.entries(metadata ?? {})) {
    const token = HEADER_TOKEN.test(name);
    if (token && HEADER_VALUE.test(value)) continue;
    const shown = token ? `'${name.slice(0, 64)}'` : describeValue(name);
    return { name, described: `(name ${shown}, value ${describeValue(value)})` };
  }
  return undefined;
}

/** Fields said already, `<disk> <name>`. Bounded: past it the point has been made. */
const said = new Set<string>();
const MAX_SAID = 64;

/** `fake.*` is what the test kit prints from a run whose log lines are otherwise dropped. */
export function warnUnsendable(
  disk: string,
  metadata: Readonly<Record<string, string>> | undefined,
): void {
  const field = unsendableField(metadata);
  if (field === undefined || !isLocal({ fallback: 'production' })) return;
  const key = `${disk} ${field.name}`;
  if (said.has(key) || said.size >= MAX_SAID) return;
  said.add(key);
  logger.warn('fake.storage.metadata', {
    cause: `the ${disk} disk kept metadata s3 refuses with X_INVARIANT: it cannot travel as an x-amz-meta-* header ${field.described}`,
    fix: METADATA_FIX,
  });
}
