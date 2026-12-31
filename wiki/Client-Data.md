# Client data

**Every browser request goes through one function, and every entity row it returns lands in one
record per `entity:id`.** You never write `fetch`, never write a store, and never mirror a row
into a signal by hand. Declare the entity, return its row, call the typed client.

Shipped in 21.0.0, both halves: the HTTP seam and the store that receives its records, with the
hooks that read it. The store is installed the first time a realtime hook runs on the page; records
answered before that wait on the page handle until it is. The design is
[`docs/architecture/21-client-data-layer.md`](https://github.com/developerz-ai/ultimate/blob/main/docs/architecture/21-client-data-layer.md).

## One idiom per task

| Task | Write | Status |
|---|---|---|
| declare what a record is | `entity('post', { columns: { id: uuid().primaryKey(), … } })` | shipped |
| an action that returns a record | `output: Post.$schema`, or a schema that contains it | shipped in 21.0.0 |
| a query whose rows are records | `rows: Post.$schema` on `query()` | shipped in 21.0.0 |
| call an action from an island | `rpc<Api['actions']>({ baseUrl: '' })` | shipped; now goes through the one transport |
| call a query from an island | `queryClient<Api['queries']>({ baseUrl: '' })` | shipped; now goes through the one transport |
| ignore an answer for a principal that signed out | `if (isSuperseded(error)) return;` | shipped in 21.0.0 |
| any other failure | `isUltimateError(error)`, then switch on `error.code` | shipped |
| install realtime in an island | nothing: `x build` does it for every island whose own graph imports `@ultimat3/realtime`. An island that reaches realtime only through a package calls `installRealtime({ signal: createSignal, cleanup: onCleanup })` in `mount` — `cleanup` releases each hook with its component (31.14.0) | shipped in 21.0.0 |
| show one record in a component | `useRecord('post', id)`: record type, then record key, from `@ultimat3/realtime` | shipped in 21.0.0 |
| show a list | `useQuery({ name: 'postList', entity: 'post' }, input)`, or `{ name, live: true }` for a live query | shipped in 21.0.0 |
| read once, no socket | `useQuery({ name: 'postList', entity: 'post' }, input)` with no `live` — one HTTP GET through the query client, rows into the same store. Nothing opens a socket (`packages/realtime/src/use-query.ts`): a list that needs no push needs no timer either — never poll | shipped in 21.0.0 |
| re-read a list on a timer | `useQuery(ref, input, { poll: pollEvery(ms) })` on a non-live ref — `refetch` through core's `visibleInterval`, in the bundle only of an island that imports `pollEvery`: no read while the tab is hidden, one make-up read when it shows, none after a lost session, stopped by `release()`. The safety read beside an at-most-once channel. A live ref refuses `poll` by type. Never a hand-rolled `setInterval` | shipped in 30.0.0 |
| poll what has no changefeed | `visibleInterval(run, ms, { maxMs? })` from `@ultimat3/core/page`, the disposer from `onCleanup`: no call while the tab is hidden, one make-up call when it shows; each failed run (a throw or rejection, re-raised for the page's error hook) doubles the wait up to `maxMs`, `8 × ms` unless you say, jittered, and a success resets it to `ms`; an async `run` is never overlapped. The first `X_UNAUTHENTICATED` / `X_SESSION_EXPIRED` on a page rendered for a principal is a lost session: every `visibleInterval` stops, `sessionIsLost()` is `true` and `onSessionLost(fn)` fires once (late subscribers at once) until `rescope()`. An anonymous page's 401 is never a loss. The sign-in UI is the app's. `guards/raw-interval.ts` refuses a bare `setInterval(` in an island | shipped in 30.0.0 |
| follow a feed that is one visitor's own (a log tail, a build's output) | a streamed action, read in a loop: `for await (const line of browserClient.tailLogs.stream({ service, after }, { signal }))`, reopened by `visibleInterval`. No poll, no `sync` role ([Realtime](Realtime#a-live-tail-one-visitors-own-stream)) | shipped |
| follow a channel | declare it on one ref in two halves: `channelRef('org-feed', { params, catchUp })` for the browser, `channel(ORG_FEED, { records, policy })` on the server. Then `useChannel(ORG_FEED, { orgId }, { onEvent, onPresence })` in the island: records reach the store, events the handlers. `usePresence(ORG_FEED, params)` for a roster. An island whose only realtime is this is never hidden while it boots ([Realtime](Realtime#which-islands-wait-for-the-pages-restore)) | shipped in 21.0.0 |
| redraw markup that holds other islands | `disposeIslands(node)` from `@ultimat3/render/client` on each element being dropped, before or after it leaves the page: every island under it (and the node itself, when it is one) has what its `mount` returned called, and one that never booted mounts nothing. Never read `el.__x` yourself | shipped in 27.6.0 |
| sign out | an action (the reference app's `endSession`, `POST /api/sessions/end`), posted by a native form, whose response appends `signOutHeaders()` from `@ultimat3/auth`: `Clear-Site-Data: "cache", "storage"` empties the page store, local storage and the service worker's cache. The redirect is a full navigation, so the next document carries the new scope | shipped in 21.0.0 |
| keep a record type on disk across reloads | `entity('post', { columns, persist: true })`. Default `false`: a record is private data, and disk is a decision | shipped in 21.0.0 |
| write with an optimistic update | `useMutation({ name: 'renamePost', local, conflict })`, posted over HTTP | shipped in 21.0.0 |

Never write `fetch(`, `new WebSocket(` or `new XMLHttpRequest(` in an island, or in anything an
island imports. `x verify`'s `boundaries` step refuses it with `X_BROWSER_TRANSPORT_BYPASS` and
names the line — in every app, `As of 2026-10`. Built in, not a file in `guards/`: there is no
opt-out and no allowlist.

| The raw call was | Write instead |
|---|---|
| an action (`POST /api/…`) | `await browserClient.<action>(input)` — `rpc<Api['actions']>` in `shared/browser-client.ts` |
| a read (`GET /_x/query/…`) | `useQuery(<QUERY_REF>, input)`; outside a component, `await browserQueries.<query>(input)` |
| a socket or an `EventSource` | `useQuery(<QUERY_REF>, input)` for rows, `useChannel(<CHANNEL_REF>, params, { onEvent })` for events |
| a file upload | `await uploadFile({ file, grant, onProgress })` from `@ultimat3/storage` — the presigned PUT is its, not yours |
| anything else | `await clientTransport({ method: 'GET', url })` from `@ultimat3/core/page` |
| a page or fragment that answers HTML, CSV or plain text | `await clientTransport({ method: 'GET', url, responseType: 'text' })` — the body as a `string`, never read off `onResponse` |

| Fact | Rule |
|---|---|
| browser-reachable | every `*.island.tsx`, every module that calls `clientTransport` / `pageClient` itself, and what each imports — followed name by name through barrels, into the app's own `packages/*` |
| not reported | a `route.ts`, a job, a task, a test: server code no island imports |
| the package boundary | the walk stops at `node_modules`. `@ultimat3/*`'s three seams are trusted, never re-read |
| a server barrel | `@ultimat3/entity` or `@ultimat3/query` imported for a VALUE in that closure is `X_BROWSER_SERVER_BARREL`; the fix names `@ultimat3/entity/record` / `@ultimat3/query/client` |
| cannot see | a browser module that is no island, names no seam and is imported by neither; a request inside an installed package; `globalThis['fetch']`; a bare `fetch(` in a file that binds its own `fetch` |

## 1. The entity is the record

```ts
// app/posts/entity.ts
import { entity, text, uuid } from '@ultimat3/entity';

export const Post = entity('post', {
  columns: { id: uuid().primaryKey(), orgId: uuid(), title: text({ max: 120 }) },
});
```

The record type is the entity name (`post`). The record key is the primary key, in declared order.
Nothing else is declared.

## 2. An action that returns the row

```ts
// app/posts/actions/rename-post.ts
import { action, t } from '@ultimat3/action';
import { Post } from '../entity';
import { postWrite } from '../policies';
import { repo } from '../repo';

export const renamePost = action({
  input: t.object({ postId: t.uuid, title: t.string }),
  output: Post.$schema, // or t.object({ post: Post.$schema.nullable() }): found at any depth
  policy: postWrite,
  handle: ({ input }) => repo.rename(input.postId, input.title), // returns the WHOLE row
});
```

Because the output schema references `Post.$schema`, the response is `{ data, records }` with the
header `x-ultimate-records: 1`. Nothing to declare. `.pick()`, `.omit()` or `.extend()` on the row
schema drops the brand, so a partial row never overwrites a full record.

## 3. A query whose rows are records

```ts
// app/posts/queries.ts
import { from, query, t } from '@ultimat3/query';
import { Post } from './entity';
import { postRead } from './policies';
import { repo } from './repo';

type PostRow = typeof Post.$row;

export const postList = query({
  input: t.object({ orgId: t.uuid }),
  policy: postRead,
  rows: Post.$schema, // without this line the rows never reach the store
  sql: ({ orgId }) =>
    from<PostRow>('posts', () => repo.list()).where({ orgId }).orderBy('id'),
});
```

`sql:` names its table as a string, so `rows:` is the one place the schema comes from. Leave it
off and the query still works, but its answer is bare rows the store never sees.

## 4. Call both from an island

```ts
// shared/browser-client.ts — type-only import of the api, so no server code reaches the island
import { rpc } from '@ultimat3/action';
import { queryClient } from '@ultimat3/query/client'; // the browser entry: 11,012 B vs 25,237 B via the barrel
import type { Api } from '../api';

export const browserClient = rpc<Api['actions']>({ baseUrl: '' });
export const browserQueries = queryClient<Api['queries']>({ baseUrl: '' });
```

| Fact | Rule |
|---|---|
| who writes the file | `x new` — `apps/web/shared/browser-client.ts`, both lines, with `browser-client.test.ts` beside it |
| app size | both lines typecheck at any size — pinned at 300 actions in 100 modules and 100 reads in 50 (`client-scale-pins.ts` in each package). `As of 2026-10`; before, a 48th module in one `defineApi` list was TS2589 |
| `pathStyle` | stated nowhere here. The server stamps `defineApi({ http: { pathStyle } })` into the document; the browser derives every action URL under it |

```ts
// app/posts/rename.island.tsx
import { isSuperseded, isUltimateError } from '@ultimat3/core';
import { browserClient } from '../../shared/browser-client';

export async function rename(postId: string, title: string): Promise<void> {
  try {
    await browserClient.renamePost({ postId, title }); // returns `data`, the envelope is stripped
  } catch (error) {
    if (isSuperseded(error)) return; // the page changed principal: render nothing
    if (isUltimateError(error) && error.code === 'X_CLIENT_TRANSPORT_FAILED') {
      // no usable answer: the network, a proxy, or a non-JSON body
    }
    throw error;
  }
}
```

`baseUrl: ''` is the page's own origin. A browser chunk has no `process.env`.

## How a record travels

| # | Where | What happens | Status |
|---|---|---|---|
| 1 | server | the action or query route runs `rowsOf(schema, answer)`, collecting every branded row as record type → record key → row | in tree |
| 2 | wire | `{ data, records, removed? }` behind `x-ultimate-records: 1`. An answer with no entity rows is byte-identical to before | in tree |
| 3 | browser | `clientTransport` decodes the envelope, checks the principal has not changed, and calls `pageClient().store.adopt(type, rows)` | in tree |
| 4 | browser | the one `RecordStore` per tab, shared by every island through `globalThis[Symbol.for('ultimate.client')]`, updates the record once | in tree (`packages/realtime/src/page-store.ts`). Installed by the first realtime hook on the page. Until one runs, step 3 finds no store and the page **holds** the records (`packages/core/src/pending-records.ts`), handing them over on install |
| 5 | component | every `useRecord` / `useQuery` showing that record re-renders, with no refetch | in tree |

## Errors you will hit

| Code | When | Fix |
|---|---|---|
| `X_CLIENT_TRANSPORT_FAILED` | no usable answer: the network refused, a proxy answered a non-2xx with no framework code, or a 2xx body was not JSON | `x doctor --json` checks the network and the gateway in front of the app, then retry. A write with no `idempotencyKey` may already have landed |
| `X_CLIENT_SCOPE_CHANGED` | the page changed principal while a read was in flight | `if (isSuperseded(error)) return;`, then read again under the new principal |
| `X_CLIENT_RECORD_ENVELOPE_INVALID` | a response carried `x-ultimate-records: 1` and a body of the wrong shape | build the body with `encodeRecordEnvelope()` from `@ultimat3/core` in the handler that set the header, or stop setting the header |
| `X_RECORD_KEY_MISSING` | a returned row lacks a primary-key column | `x entities show <entity> --json` lists the key. Return the whole row |
| `X_MUTATOR_CLOCK_MISSING` | a mutator declares `conflict: 'last-write-wins'` and its entity has no number `updatedAt`, or its output has no entity row | add `updatedAt` (a number, epoch ms, written by the server) to the entity, or declare `conflict: 'server-wins'` |
| `X_REALTIME_UNINSTALLED` | a realtime hook ran in an island that never called `installRealtime()` | `x build`. If the island reaches realtime only through a package, call `installRealtime({ signal: createSignal, cleanup: onCleanup })` in its `mount` |
| `X_RECORD_REJECTED` | a row reached the store with no key, or not as an object | `x entities show <entity> --json` lists the key. Return whole rows |
| `X_CONTRACT_DRIFT` | the client bundle and the server are on different builds | reload the page to pick up the new client bundle |

Full rows: [Error codes](Error-Codes).

## Shared island chunks

**By default the build groups islands by route.** Islands rendered on exactly the same set of
routes are one split build: a module they share is one `/islands/chunk-<hash>.js` the page fetches
once. Every other island is built alone, self-contained, so no route pays for an island it does
not render. The groups are read from each `page.tsx`'s `island({ src })` declarations
(`packages/cli/src/island-groups.ts`). Measured `As of 2026-11-10`: the reference app's
`/posts/:id` (three islands on that route only) 95,754 → 65,676 B; every other route unchanged.

**`islands: { sharedChunks: true }` in `app.config.ts` is one group holding every island.** Off by
default, by measurement (`packages/core/src/config-islands.ts`): tree shaking across one build
keeps what any importer uses, so an island that takes one helper from a module the others use
heavily pays for all of it — the reference app's plain-DOM update banner went 712 → 16,288 B.

**What "by route" costs a page with several islands.** A group is the EXACT set of routes, so one
more page naming one island of a group moves that island out: it is built under its new route
set, alone unless another island shares that set, with its own copy of `@ultimat3/ui`.
The islands left keep their group. A page loading islands from three builds carries three copies
(of Solid, one: [below](#one-solid-for-every-island)). Measured
`As of 2026-11-30` on one app's frame pages (a palette, a toast region, a theme toggle, a push
button): by route, `/dashboard` 143.8 kB and a settings page 152.6 kB; with `sharedChunks`, 115.1 kB
and 122.6 kB; a page with two islands that already shared a group, 108.2 → 111.0 kB.
`X_BUDGET_EXCEEDED` says so where it applies: on a page loading two or more islands built apart,
its fix ends `; or islands: { sharedChunks: true } in app.config.ts`, naming the islands. It is
withheld on a page that loads a shared chunk: some of its islands are one build already.

| Turn it on when | Leave it off when |
|---|---|
| shared code cached across pages is worth more than each page's first-visit bytes | an island is small and plain-DOM, or the islands share little |
| `x build --target static`, then `x verify --only budgets`, shows no route growing | any route's `budget.js` grows past its budget |

**`islands: { sharedChunks: true, minChunkSize: 16_384 }` folds the small ones.** One split build of
many islands leaves chunks of a few hundred bytes, each a request. Under this many source bytes, a
chunk goes into one that is loaded wherever it is, if its modules run nothing at the top level:
nothing lazy becomes eager. 16,384 is the value Bun's documentation gives for browsers. Measured
`As of 2026-12-25` on `examples/dummy` (Bun 1.5.0; each page's islands and all they import,
minified, before compression):

| page | scripts, `0` | scripts, `16_384` | bytes |
|---|---|---|---|
| `/feed` | 21 | 17 | +1,404 to 226,182 |
| `/posts/board` | 18 | 14 | +2,782 to 137,205 |
| `/posts/:id` | 18 | 16 | -138 to 174,594 |
| `/settings` | 15 | 11 | +2,182 to 115,709 |

Set it where requests are what costs (HTTP/1.1, a proxy that limits requests per address), never to
save bytes. Without `sharedChunks` those pages load the same files at either size.

Layering: the last config layer that states `sharedChunks` wins; absent everywhere is `false`
(`mergeIslands`). A value that is not a boolean is refused at boot (`X_CONFIG_INVALID`). `As of
2026-11`.

## One Solid for every island

**A page that renders two or more Solid islands built apart downloads Solid once**, `As of
2026-12-23`: a frame's island beside a page's, or two islands that are not one route group. No
config. The build gives that route `/islands/vendor-solid.<hash>.js`, holding only the Solid names
its own islands import, and a form of each island that loads it. Measured (Bun 1.5.0, solid-js
2.0.5, a bell in the frame, minified / gzip):

| page | a copy per island | one download | saved |
|---|---|---|---|
| the frame's bell alone | 35,499 / 14,463 B | the same files | 0 |
| bell + a counter | 70,227 / 28,597 B | 36,131 / 15,004 B | 34,096 / 13,593 B |
| bell + a `<For>` list | 75,279 / 30,610 B | 41,227 / 17,052 B | 34,052 / 13,558 B |
| bell + a `createStore` list | 99,262 / 39,312 B | 65,612 / 25,915 B | 33,650 / 13,397 B |
| bell + two counters of one route group | 76,234 / 31,396 B | 41,934 / 17,587 B | 34,300 / 13,809 B |

| Rule | |
|---|---|
| **Each island still has its own Solid.** | The file is a function each build calls. An uncaught error in one island, or a read it is waiting on, never stops or delays another. So a signal is reactive only in the island that made it: pass islands records or a channel ([Realtime](Realtime)), never an accessor on `window` |
| A page with one Solid island | keeps the self-contained file it had, byte for byte |
| A page where sharing would be more bytes | keeps them too: each route is weighed both ways |
| A surface in `navigation.client` | never shares. The tab keeps an island's module across swaps, by URL: a second form of the frame's island would be a second copy of its module state |
| Islands of one route group | are one build on one Solid, so a signal in a module they share is reactive in all of them. An uncaught error stays in the island it happened in ([below](#an-error-stays-in-its-island)) |
| An island importing a Solid package whole (`import * as solid`, a dynamic import) | stays self-contained; the others on the page still share |
| The next page | loads its own vendor, so a first visit saves and a later one pays a little: counter, then list, downloads 41,227 B for the list against 39,780 B with a copy per island. Going on to the bell-only page downloads the bell's self-contained file (35,499 B), which a copy per island would have cached |

`islands: { vendorSolid }` in `app.config.ts` overrides it:

| Value | Every route |
|---|---|
| not set | as above |
| `false` | a copy per island, always |
| `true` | ONE vendor for the whole app, the union of every island's names; each island still runs its own Solid. After the first page each next one costs only its islands (438 B for the list above); a page with one island costs more (35,499 → 65,145 B) |

The vendor counts once per route in `budget.js`, is precached and preloaded like any shared chunk,
and adds one request. An `islands.vendorSolid` that is not a boolean is `X_CONFIG_INVALID`.

## An error stays in its island

`As of 2026-12-24`. Solid stops its whole reactive system on an error no boundary takes. Islands
rendered on exactly the same routes run on one Solid, so one island's bug used to freeze the others
until a reload. The build now puts a boundary at each `render` root of such a group, and at each
root made outside a component:

| The island throws | Result |
|---|---|
| on its first render | `mount` throws, as always: `mountOver` puts the server's markup back, the root is marked `data-x-failed` |
| later: an effect's body, a JSX expression, a component, an async read | the island keeps its last good markup and draws again on the next value it can; the error goes to `reportError`, so `clientErrors` reports it once |
| in the function an effect reads its signals with (the first argument of `createEffect`) | that run of the effect is skipped, the island goes on, and `clientErrors` reports it once. Solid alone writes it to the console and nowhere else, and an `<Errored>` never sees it |
| in an effect made outside `render`: a `createRoot` in a shared module, or straight in `mount` | reported once. The rest of that root's effects wait until what threw reads a value it can take |
| in an event handler | an ordinary uncaught error, as always |

The page's other islands keep working in every row. No code to write, and an `<Errored>` of your own
still comes first where Solid gives it the error. An effect with an error arm (`{ effect, error }`)
keeps it. Cost: 5,928 B (2,380 B gzip) once per group, measured on the reference app's
`/posts/:id` (three islands), and up to 361 B more when its islands make effects and roots of their
own. A group none of whose islands calls Solid's `render` pays for no boundary and has none: an error
in a `createRoot` there still stops the group.

**A page with one island carries none of it.** That island has a Solid to itself, so it stops nobody
else. What it does not get is the third row's report: there a throw in an effect's first function
still reaches the console only ([known gap](Known-Gaps#open)). Keep that function to signal reads
and do what can throw in the second one.

What a group still shares, because its islands are one Solid: a signal written in the same tick as
the write that sends another island's read pending waits for that read. Every other write goes
through.

## Island mounts that never leave a blank box

**An island's `mount` draws through `mountOver`** (`@ultimat3/render/client`): it clears the
server's markup for the live render — Solid's `render` APPENDS — and puts that markup back when
the render throws, then rethrows. The hydration runtime still marks the root `data-x-failed`, and
`clientErrors` still reports it once. A visitor sees the server's HTML, never an empty box. 2.4 kB
in a chunk; framework-neutral (the caller hands in the draw).

**What the visitor did before the mount is kept** (`As of 2026-12`): typed text, a pick, a tick, focus
and caret, an open popover, a scroll. A field put back fires `input` and one `change`, a tick one
`click`, so an island that saves on `change` saves that edit once. Only a field a person was heard to
edit is carried: a value the browser put back on Back or a reload is not, and the island hears nothing
of it, so a colleague's newer value stands. Text typed before the page's own script ran is lost.
A password and a file input are never carried, nor a `contenteditable` ([known gap](Known-Gaps#open)).

```tsx
import { mountOver } from '@ultimat3/render/client';
import { render } from '@solidjs/web';

function Counter(props: { start: number }) {
  return <p>{props.start}</p>;
}

export function mount(el: HTMLElement, props: { start: number }): () => void {
  return mountOver(el, (root) => render(() => <Counter {...props} />, root));
}
```

`x g island`, `x new` and the resource form island write it. An app scaffolded earlier adopts
through the `island-mount-clears` guard, which `x new` ships and an older app installs:

| Step | Command |
|---|---|
| install the guard | `x g guard island-mount-clears` |
| find each island that empties its wrapper outside `mountOver` | `x verify --only boundaries` — one finding per clear, at its line |
| fix each | delete `el.textContent = ''` and end `mount` with `return mountOver(el, (root) => render(() => <Island {...props} />, root))` |

The guard reads `.textContent = ''`, `.innerHTML = ''` and `.replaceChildren()` on `mount`'s own
first parameter in a `*.island.tsx` that calls no `mountOver(`. A clear of an element INSIDE the
wrapper — a handler emptying an output region — is the island's own business and is not read.
`As of 31.15.0`.

