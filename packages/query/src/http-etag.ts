// Single responsibility: a declared read's validator. The ETag is a strong hash of the bytes the
// policy already judged, keyed to the actor who was judged, and the 304 is `@ultimat3/http`'s
// `notModified` — the one `If-None-Match` reader, so this file never compares a header itself.

import { grantAuthority } from '@ultimat3/core';
import { notModified, PRIVATE_REVALIDATE, type UltimateRequest } from '@ultimat3/http';

/**
 * `"<sha-256, base64url>"` over the actor's authority, the request target and the body. The
 * authority is in the hash so one actor's validator never confirms that another's rows are
 * unchanged: two callers seeing the same bytes still hold two validators. The target (method, path
 * and query string, so the read's input) is in it for the same reason across inputs: one caller's
 * validator for one tenant's or one project's answer never confirms another's, even when the two
 * answers are the same bytes. The actor's facts are left out: whatever they changed is in the body.
 */
function etagOf(authority: string, target: string, body: ArrayBuffer): string {
  const hasher = new Bun.CryptoHasher('sha256');
  hasher.update(authority);
  hasher.update('\0');
  hasher.update(target);
  hasher.update('\0');
  hasher.update(body);
  return `"${hasher.digest('base64url')}"`;
}

/**
 * The answer with its validator, or the bodiless 304 when the caller already holds it. Called with
 * the response `runQuery` produced, so the policy and the rate limit have already run: a 304 is
 * still a read of that person's rows. Only a 200 carries one — a refusal is never revalidated, and an
 * answer a row was left out of (`row-tally.ts`) is not handed here: no store keeps that one.
 */
export async function withValidator(
  request: UltimateRequest,
  response: Response,
): Promise<Response> {
  if (response.status !== 200) return response;
  const body = await response.arrayBuffer();
  const target = `${request.method} ${request.url.pathname}${request.url.search}`;
  const etag = etagOf(grantAuthority(request.ctx.actor), target, body);
  const headers = new Headers(response.headers);
  headers.set('cache-control', PRIVATE_REVALIDATE);
  headers.set('etag', etag);
  const unchanged = notModified(request, etag, headers);
  if (unchanged !== undefined) {
    // A 304 carries no body, and no header describing one.
    unchanged.headers.delete('content-length');
    unchanged.headers.delete('content-type');
    return unchanged;
  }
  return new Response(body, { status: 200, headers });
}
