// Whether what `tenant.resolve` threw is the app's ANSWER to this caller, or a lookup that failed.
//
// A resolver asks other code first, and most of what that code throws is a registered 4xx too: a
// row not found, a tenancy guard, a 404 of a service it called. Those answer the resolver's own
// question, so their words were never written for the caller (#1877). One rule for a bearer mount and
// for `defineAppMcp({ tenant })`, which imports it.

import type { UltimateError } from '@ultimat3/core';
import { FRAMEWORK_CODE, isUltimateError, stringField } from '@ultimat3/core';
import { ERROR_STATUS } from './error-map';
import { statusFor } from './error-status';

/**
 * Deliberate is what only the app can have said, read off the error alone. ALL of:
 * - built in this process, and not rebuilt from another service's answer (`meta.origin: 'remote'`);
 * - a code the APP gave its status (`defineError`, `registerErrorStatus`). A framework code is
 *   thrown by every layer below a resolver, so `X_FORBIDDEN` says nothing about who meant it;
 * - a 4xx, and not 404. `null` already says "no such tenant for you" without telling a tenant that
 *   exists from one that does not; an app's own not-found in its place would tell them apart.
 */
export function isTenantRefusal(thrown: unknown): thrown is UltimateError {
  if (!isUltimateError(thrown) || isRemote(thrown)) return false;
  const code = stringField(thrown, 'code');
  if (code === undefined || !FRAMEWORK_CODE.test(code)) return false;
  if (Object.hasOwn(ERROR_STATUS, code)) return false;
  const status = statusFor(code);
  return status >= 400 && status < 500 && status !== 404;
}

/** A value that refuses to be read is not one this app built for a caller. */
function isRemote(error: UltimateError): boolean {
  try {
    return error.meta?.['origin'] === 'remote';
  } catch {
    return true;
  }
}
