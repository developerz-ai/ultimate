// What a request of the client router is for, as the navigation fixtures write it down: `soft`,
// `prefetch`, `refresh` for a `soft` with the header of its own beside it, `full` for the browser's.
// With it, what makes a page send a prefetch, and why one never came.

export const purposeOf = (headers: Headers): string => {
  const said = headers.get('x-ultimate-navigation') ?? 'full';
  if (said === 'soft') return headers.get('x-ultimate-refresh') === '1' ? 'refresh' : 'soft';
  return said === 'prefetch' || said === 'full' ? said : `unknown:${said}`;
};

/**
 * The expression that puts a pointer on link `id`, over a connection the test names. The router asks for
 * nothing ahead of a click on a `2g` one, and Chrome calls it that off its OWN traffic (its component and
 * model downloads, never a request to this server): on a busy machine each hover after that verdict went
 * unanswered.
 */
export const hovering = (id: string, connection = '4g'): string =>
  `Object.defineProperty(navigator, 'connection', { configurable: true, value: { effectiveType: '${connection}' } });
   document.getElementById('${id}').dispatchEvent(new PointerEvent('pointerover', { bubbles: true }))`;

/** Where the page stood and what it had fetched: one expression, so a stalled page answers it or fails. */
const STANDING =
  '[location.pathname, document.visibilityState, navigator.connection?.effectiveType, ...performance.getEntriesByType("resource").map((e) => e.name + " " + Math.round(e.duration) + "ms")].join(", ")';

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
