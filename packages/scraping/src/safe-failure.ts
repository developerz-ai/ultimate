// The error a run ends with, without the run's secrets. A refusal quotes the address it refused,
// and a key in a query string is in that address: from there it was the job's log line, the
// dead-letter row and every `x jobs show`. Done where the error LEAVES the run, so it holds for an
// error the body wrote itself as well as for each of this package's own.
//
// In a run that holds a secret the error is BUILT AGAIN, from redacted text. No object somebody else
// made is handed on, so none can keep a secret in a place nobody looked.

import {
  ERROR_RETRY_KINDS,
  hasErrorCode,
  isUltimateError,
  renderFixShellArg,
  stringField,
  UltimateError,
} from '@ultimat3/core';
import { isStepSuspension } from '@ultimat3/jobs';
import { isScrapeError, SCRAPE_ERROR_CODES, ScrapeError } from './errors';
import type { ScrapeSecrets } from './secrets';
import { redactorOf, SECRET_PLACEHOLDER } from './secrets';

type Clean = (text: string) => string;

/** A framework error's `meta` as its `--json` prints it, each text of it redacted, names included. */
function safeMeta(error: UltimateError, clean: Clean): Record<string, unknown> | undefined {
  try {
    const { meta } = UltimateError.prototype.toJSON.call(error);
    if (meta === undefined) return undefined;
    return JSON.parse(JSON.stringify(meta), (_key, value: unknown) => {
      if (typeof value === 'string') return clean(value);
      // Only one that is the secret from end to end: a count that happens to hold its digits is not.
      if (typeof value === 'number' && clean(String(value)) === SECRET_PLACEHOLDER) {
        return SECRET_PLACEHOLDER;
      }
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
      return Object.fromEntries(Object.entries(value).map(([name, item]) => [clean(name), item]));
    });
  } catch {
    // A `meta` that cannot be read says nothing to a reader either.
    return undefined;
  }
}

/** The error behind `thrown`, as one line. A framework error's `cause` is one already. */
function causeOf(thrown: unknown): string | undefined {
  try {
    const { cause } = thrown as { readonly cause?: unknown };
    if (typeof cause === 'string') return cause;
    const message = stringField(cause, 'message');
    return message && `${stringField(cause, 'name') ?? 'Error'}: ${message}`;
  } catch {
    return undefined;
  }
}

/**
 * `thrown`, said again with the run's secrets redacted: a `ScrapeError` or an `UltimateError` with
 * its code, cause, fixes, retry and meta, and anything else an `Error` with its name, message, cause
 * and `code`. `thrown` itself when the run holds nothing to redact.
 */
export function safeFailure(thrown: unknown, secrets: ScrapeSecrets): unknown {
  const clean = redactorOf(secrets);
  // A step that suspends the run is no failure, and the job knows it by the object.
  if (clean === undefined || isStepSuspension(thrown)) return thrown;
  if (typeof thrown === 'string') return clean(thrown);
  const text = (key: string): string | undefined => {
    const said = key === 'cause' ? causeOf(thrown) : stringField(thrown, key);
    return said === undefined ? undefined : clean(said);
  };
  // What the retry is decided by: a code this process knows did not come from a site, and a secret
  // spelled like part of it must not turn a refused login into a retry.
  const thrownCode = stringField(thrown, 'code');
  const said = thrownCode !== undefined && hasErrorCode(thrownCode) ? thrownCode : text('code');
  const cause = text('cause');
  const message = text('message') ?? cause ?? 'what was thrown is no error, and says nothing';
  let safe: Error;
  if (isUltimateError(thrown)) {
    const code = said ?? 'X_INTERNAL';
    const init = {
      cause: cause ?? message,
      fix: text('fix') ?? `x errors explain ${renderFixShellArg(code, '<code>')} --json`,
      retry: ERROR_RETRY_KINDS.find((kind) => kind === stringField(thrown, 'retry')),
      meta: safeMeta(thrown, clean),
    };
    const ours = SCRAPE_ERROR_CODES.find((known) => known === code);
    safe =
      isScrapeError(thrown) && ours !== undefined
        ? new ScrapeError({ ...init, code: ours })
        : new UltimateError({
            ...init,
            code,
            callerFix: text('callerFix'),
            docs: text('docs'),
            remoteTitle: text('title'),
          });
  } else {
    safe = new Error(message, cause === undefined ? {} : { cause });
    if (said !== undefined) Object.assign(safe, { code: said });
  }
  const name = text('name') ?? 'Error';
  Object.defineProperty(safe, 'name', { value: name, configurable: true, writable: true });
  // The frames of the throw, under the message as it is said now: a stack repeats the old one.
  const frames =
    text('stack')
      ?.split('\n')
      .filter((line) => /^\s+at\s/.test(line)) ?? [];
  safe.stack = [`${name}: ${safe.message}`, ...frames].join('\n');
  return safe;
}
