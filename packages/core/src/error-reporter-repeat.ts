// Single responsibility: which failures a request has already reported. A failure can pass two layers that each report it,
// a tool and the route that called it, and it is one failure: the first counts.
//
// Per request, never per process: a promise that failed once at boot throws the same object at every
// request after it, and each of those failed.

/**
 * How many requests one error object is remembered for. An object thrown for good would otherwise
 * collect an id per request for as long as the process lives. Past this many between two layers of
 * one request, that request counts twice.
 */
export const REQUESTS_REMEMBERED = 100;

/** For each error object the requests it was reported in, and whether as a failure. */
let reported = new WeakMap<object, Map<string, boolean>>();

const isObject = (error: unknown): error is object => typeof error === 'object' && error !== null;

/**
 * Whether `requestId` already reported this very object. A `warning` (`failed: false`) hides no
 * `error` that follows it: a job's retries are the one and its end is the other.
 */
export function isRepeat(error: unknown, requestId: string | undefined, failed: boolean): boolean {
  if (!isObject(error) || requestId === undefined) return false;
  const before = reported.get(error)?.get(requestId);
  return before === true || (before === false && !failed);
}

/** Called once a reporter has taken the report: one that threw leaves the failure to the next layer. */
export function rememberReport(
  error: unknown,
  requestId: string | undefined,
  failed: boolean,
): void {
  if (!isObject(error) || requestId === undefined) return;
  const requests = reported.get(error) ?? new Map<string, boolean>();
  requests.set(requestId, failed);
  if (requests.size > REQUESTS_REMEMBERED) {
    const [oldest] = requests.keys();
    if (oldest !== undefined) requests.delete(oldest);
  }
  reported.set(error, requests);
}

/** Test seam, through `resetErrorReporting`. */
export function forgetReports(): void {
  reported = new WeakMap();
}
