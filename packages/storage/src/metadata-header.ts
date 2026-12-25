// Single responsibility: the metadata s3 can carry, stated once. S3 sends each field as an
// `x-amz-meta-*` header, so `put()` refuses the rest on EVERY disk: a suite on the memory disk is
// never green on a call production refuses.

import { describeValue } from '@ultimat3/core';

/** Printable ASCII: what one HTTP header value may carry, on the way in and on the way out. */
export const HEADER_VALUE = /^[\x20-\x7e]*$/;

/** RFC 9110 `token` — the only bytes an `x-amz-meta-<name>` header name may carry. */
const HEADER_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

export const METADATA_FIX =
  'put(key, body, { metadata: { title: encodeURIComponent(title) } })   # values printable ASCII, names of letters, digits and hyphens; decodeURIComponent(value) where it is read';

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
