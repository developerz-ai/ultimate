// Is the caller a browser? One sniff for every HTML answer this package renders — the dev overlay
// and the production error page need the identical answer, and a second sniff would let a client
// get the overlay in dev and JSON in production. How a value becomes markup is core's `escapeHtml`.

/** `application/json`, `application/problem+json`: a client that says which document it reads. */
const NAMES_JSON = /[/+]json\b/i;
/** A program's credential: a browser puts none on a navigation. `Basic` it does, behind a proxy. */
const BEARER = /^bearer\s/i;

/**
 * Does this caller render HTML? One sniff, three readers — the dev overlay, the production error
 * page and the sign-in redirect — so a browser cannot be handed a page by one of them and a
 * problem document by the next for the same request.
 *
 * `Accept` first. A navigation whose `Accept` names no type (a webview, a proxy that rewrote it) is
 * known by `Sec-Fetch-Mode`, which a browser sets itself and no script can: a `fetch()` and an image
 * never carry `navigate`. A client that copied a browser's headers and brings a bearer token is an
 * API client: it is told its token was refused, never sent to a sign-in page.
 */
export const acceptsHtml = (request: Request): boolean => {
  const accept = request.headers.get('accept') ?? '';
  if (accept.includes('text/html')) return true;
  return (
    request.headers.get('sec-fetch-mode') === 'navigate' &&
    !NAMES_JSON.test(accept) &&
    !BEARER.test(request.headers.get('authorization') ?? '')
  );
};
