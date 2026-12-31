// What a request of the client router is for, as the navigation fixtures write it down: `soft`,
// `prefetch`, `refresh` for a `soft` with the header of its own beside it, `full` for the browser's.

export const purposeOf = (headers: Headers): string => {
  const said = headers.get('x-ultimate-navigation') ?? 'full';
  if (said === 'soft') return headers.get('x-ultimate-refresh') === '1' ? 'refresh' : 'soft';
  return said === 'prefetch' || said === 'full' ? said : `unknown:${said}`;
};

/** Where the page stood and what it had fetched: one expression, so a stalled page answers it or fails. */
const STANDING =
  '[location.pathname, document.visibilityState, ...performance.getEntriesByType("resource").map((e) => e.name + " " + Math.round(e.duration) + "ms")].join(", ")';

/**
 * Why a request never became a route's execution, as far as both ends can say: the page never sent it,
 * the server got it and refused it before a route, or the test stood on another page than it thought.
 */
export async function missingRoute(
  line: string,
  ran: readonly string[],
  requests: readonly string[],
  read: (expression: string) => Promise<unknown>,
): Promise<string> {
  const page = await read(STANDING).catch(String);
  return `no route recorded '${line}': ran ${JSON.stringify(ran)}, last requests ${JSON.stringify(requests.slice(-6))}, page ${String(page)}`;
}
