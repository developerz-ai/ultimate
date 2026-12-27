/**
 * The `<meta name>`s a rendered document hands its page client. Tier 0 because the WRITER is
 * `@ultimat3/render` (tier 4) and the READERS are core's `pageClient()`, `@ultimat3/realtime`'s
 * socket host (tier 3) and `@ultimat3/pwa`'s skew check — one literal per fact, never retyped.
 */

/** The page's principal: content = that principal, empty = anonymous, absent = unscoped. */
export const CLIENT_SCOPE_META = 'ultimate-scope';

/**
 * The same scope on the RESPONSE of a private document, so a service worker — which never parses
 * HTML — can partition its offline pages by principal. Present only where the meta is; its value
 * is the meta's (`''` for the anonymous visitor).
 */
export const CLIENT_SCOPE_HEADER = 'x-ultimate-scope';

/**
 * On a REPLAY of a queued offline write, the principal whose queue holds it, as
 * `principalScopeName` spells it. `@ultimat3/realtime`'s outbox sends it and `@ultimat3/action`'s
 * route refuses a session that is someone else (`X_REPLAY_PRINCIPAL_MISMATCH`): two tier-3 packages
 * that cannot import each other, agreeing here. Absent on every write that is not a replay.
 */
export const CLIENT_REPLAY_SCOPE_HEADER = 'x-ultimate-replay-scope';

/**
 * A principal as one non-empty token: the page's outbox partition and the replay header's value.
 * Never blank for the anonymous visitor, because a proxy may drop an empty header and a dropped one
 * claims nobody. Prefixed so a principal spelled `anon` is not the anonymous visitor.
 */
export function principalScopeName(principal: string | null): string {
  return principal === null ? 'anon' : `p:${principal}`;
}

/**
 * The build id the document was rendered by. `x-ultimate-build` — the same spelling as the header,
 * and the one `@ultimat3/pwa` shipped as `BUILD_ID_META`, so no shipped reader changes.
 */
export const CLIENT_BUILD_META = 'x-ultimate-build';

/**
 * `event.data.type` of the message a service worker posts to its windows when a newer build is
 * waiting (`{ type, to: <build id> }`). Sent by `@ultimat3/pwa`'s emitted `sw.js`, read by an app's
 * update banner — one literal both import, beside the build id it is about. Posted TO the worker it
 * asks for the same answer: the notice goes out once, and a banner mounted later has missed it.
 */
export const APP_UPDATE_MESSAGE = 'AppUpdateAvailable';

/**
 * How this server turns an action's name into its URL (`defineApi({ http: { pathStyle } })`), for
 * the browser's `actionPath`. Written only for a style other than the default: absent IS
 * `'resource'`, so an app that declares nothing renders the bytes it always did.
 */
export const CLIENT_PATH_STYLE_META = 'ultimate-path-style';

/**
 * Every PINNED action and query (`http: { path, method }`) the server serves, as one JSON object
 * (`client-paths-pins.ts` owns the format). A browser caller reaching one BY NAME — `rpc`,
 * `queryClient`, `useQuery`, `useMutation`, the outbox — goes where the declaration put it, and
 * no browser ref restates a pin it could drift from. Absent when nothing is pinned.
 */
export const CLIENT_PINS_META = 'ultimate-pins';

/** Where the page's one socket dials: `/_x/sync`, or the deployment's absolute `SYNC_URL`. */
export const CLIENT_SYNC_META = 'ultimate-sync';

/** The worker script that hosts the socket; absent when the app has no realtime. */
export const CLIENT_SYNC_WORKER_META = 'ultimate-sync-worker';

/**
 * The record types the client keeps on disk — the entities registered with `persist: true`,
 * comma-separated (`post,comment`). The browser holds no entity declarations, so this is the one
 * place it learns which types `@ultimat3/realtime`'s persister may write. Absent = none.
 */
export const CLIENT_PERSIST_META = 'ultimate-persist';

/**
 * The page outbox's ceiling — `realtime.maxQueued` in `app.config.ts`, as a decimal count. Read by
 * `@ultimat3/realtime`'s page boot, which builds the outbox. Absent = no ceiling.
 */
export const CLIENT_OUTBOX_MAX_META = 'ultimate-outbox-max';

/**
 * On the boot script of an app that queues no write: where the boot with the outbox is. The page
 * fetches it only when an earlier build left a write on this browser's disk.
 */
export const CLIENT_OUTBOX_SRC_ATTRIBUTE = 'data-x-outbox';

/**
 * The client router's request headers (`@ultimat3/render`'s `navigation.ts`), read by
 * `@ultimat3/http`'s navigation gate before any app code runs. `soft` is a visit the router will
 * swap in; `prefetch` is a guess nobody clicked yet — answered only by a route that opted in.
 */
export const CLIENT_NAVIGATION_HEADER = 'x-ultimate-navigation';

/**
 * Beside a `soft` that asks for the page on screen again, which nobody clicked: an offline service
 * worker has no page to answer it with. A header of its own, for an app reads the two words above.
 */
export const CLIENT_NAVIGATION_REFRESH_HEADER = 'x-ultimate-refresh';

/** `<app>:<surface>` of the document the router is running in — the only pages it may swap in. */
export const CLIENT_NAVIGATION_SURFACE_HEADER = 'x-ultimate-surface';

/**
 * The principal of the document the router is running in, when it carries `ultimate-scope`.
 * Absent means an unscoped document. A page rendered for someone else is refused before `load`.
 */
export const CLIENT_NAVIGATION_SCOPE_HEADER = 'x-ultimate-navigation-scope';

/**
 * On a `204` to a router request: "load THIS with a real navigation". The server answers it
 * instead of a redirect (the handler already ran; the browser follows once) and instead of a page
 * that must be a real document load (nothing ran; the browser loads it once).
 */
export const CLIENT_NAVIGATION_LOCATION_HEADER = 'x-ultimate-location';

/**
 * On the redirect a REFUSED form submission is answered with: `@ultimat3/action`'s `native`, back to
 * the form, and `@ultimat3/http`'s sign-in wall. Nothing was taken, so the router keeps what the
 * person typed for that form. A success carries none: its form starts empty.
 */
export const CLIENT_NAVIGATION_REFUSED_HEADER = 'x-ultimate-refused';

/**
 * The query parameter `@ultimat3/action` puts on a native answer's redirect: the submission's id.
 * Said here because the router reads past it: the page after an answer is the page before it.
 */
export const ACTION_ANSWER_PARAM = 'x_answer';

/**
 * The hidden field a rendered form carries its key in (`@ultimat3/action`'s `useFormKey`). Said here
 * because the router's draft compares a form by its hidden fields and must read past this one: the
 * key is new at every render, the form is not.
 */
export const FORM_KEY_FIELD = 'x_form_key';
