// Compile-time pins: an app's own function over `defineRoute` keeps every check `defineRoute`
// makes on a page, with the types this package already exports. Source, not a `.test.ts`, for
// `type-pins.tsx`'s reason: `tsconfig.json` excludes tests, so a claim written in one never fails.
// Emits nothing and is imported by nothing.

import type { LoadRequirement, RouteConfig, RouteData, RouteDefinition } from './route';
import { defineRoute } from './route';

/** What the group decides and a page may restate. */
type Default = 'offline' | 'hydrate';
/** What the group decides and a page may not say. */
type Fixed = 'render' | 'policy';

/** The shape an app writes: defaults first, the page over them, the fixed keys last. */
const groupRoute = <TData = RouteData>(
  route: Omit<RouteDefinition<TData>, Default | Fixed> &
    Partial<Pick<RouteDefinition<TData>, Default>> &
    LoadRequirement<TData>,
): RouteConfig<TData> =>
  defineRoute<TData>({
    offline: 'runtime',
    hydrate: 'never',
    ...route,
    render: 'ssr',
    policy: { permission: 'org:read' },
  });

const post = { post: { title: 'Hello' } };

/** `load`'s answer types `meta` through the wrapper, as it does on `defineRoute` itself. */
export const _loadTypesMeta = (): RouteConfig<typeof post> =>
  groupRoute({
    load: () => post,
    meta: ({ data }) => ({ title: data.post.title }),
  });

/** A page of the group may restate a default. */
export const _aDefaultIsRestated = (): RouteConfig =>
  groupRoute({ offline: 'network-only', meta: ({ url }) => ({ title: url }) });

export const _aRicherMetaStillNeedsItsLoad = (): unknown =>
  // @ts-expect-error `data.post` comes from nowhere: the wrapper carried `LoadRequirement`.
  groupRoute<typeof post>({ meta: ({ data }) => ({ title: data.post.title }) });

export const _metaIsStillRequired = (): unknown =>
  // @ts-expect-error a page of the group without a `<head>`.
  groupRoute({ offline: 'runtime' });

export const _aFixedGuardIsNotThePages = (): unknown =>
  // @ts-expect-error the group fixes the guard, so a page cannot widen it.
  groupRoute({ policy: { permission: 'public:read' }, meta: () => ({ title: '' }) });

export const _aDefaultIsNotErased = (): unknown =>
  // @ts-expect-error `undefined` is not a strategy: it would erase the default under the spread.
  groupRoute({ offline: undefined, meta: () => ({ title: '' }) });

export const _anUnknownKeyIsRefused = (): unknown =>
  // @ts-expect-error a typo is not a route key.
  groupRoute({ ofline: 'runtime', meta: () => ({ title: '' }) });
