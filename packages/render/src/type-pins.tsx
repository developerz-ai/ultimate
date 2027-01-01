// Compile-time pins for the route's data seam, a function an app writes over `defineRoute`, and
// island JSX. Source, not a `.test.ts`: `tsconfig.json` excludes those, so `tsc -b` never reads one
// and a type-level claim in it can never fail. This module emits nothing and exports nothing
// anybody imports — a regression here is a build error, the only enforcement that counts.
//
// `.tsx`, not `.ts`, since 1.2.0: half of what is pinned here is only decidable by writing the JSX
// an author writes. `jsxImportSource` is `solid-js` in `tsconfig.base.json` and in both tracked
// apps, so the `<ContactSales />` below is checked against the SAME `JSX.Element` a page is —
// which is the only way a regression to `IslandNode` fails a build rather than a reader's review.

import { Hole } from './hole';
import type { IslandComponent } from './island';
import { island } from './island';
import type { JsonValue } from './island-props';
import type { RouteDescriptor } from './registry';
import type {
  LoadRequirement,
  RouteBudget,
  RouteConfig,
  RouteContext,
  RouteData,
  RouteDefinition,
} from './route';
import { defineRoute } from './route';

/** Fails to compile when `T` is anything but `true`. The whole mechanism. */
type Assert<T extends true> = T;

type BlogPost = { readonly post: { readonly title: string } };

/**
 * What makes `routeDataFor`'s no-`load` branch sound. `RouteContext` has to BE a `RouteData` —
 * an `interface` is not, because only an alias gets the implicit index signature, and declaring
 * it as one is what turned that branch's `as unknown as TData` into a checked narrowing.
 */
export type _ContextIsRouteData = Assert<RouteContext extends RouteData ? true : false>;

/**
 * A route that loads nothing still declares nothing extra. `LoadRequirement` collapses to
 * `unknown` for the default `TData`, so every route that shipped before `load` existed — and
 * every route that only reads `data.url` / `data.params` — keeps compiling untouched.
 */
export type _DefaultDataNeedsNoLoad = Assert<
  RouteDefinition extends RouteDefinition & LoadRequirement<RouteData> ? true : false
>;

/**
 * …and a `meta` reading a field the context cannot supply forces one. Pinned as the required
 * `load` key rather than "does not compile", because that is the exact thing the intersection
 * adds: without it, `defineRoute<BlogPost>({ meta: (c) => c.data.post.title })` type-checked and
 * rendered `undefined` in a `<title>`.
 */
export type _RicherDataRequiresALoad = Assert<
  undefined extends LoadRequirement<BlogPost>['load'] ? false : true
>;

type ContactModal = IslandComponent<readonly ['subject']>;
type ContactModalProps = Parameters<ContactModal>[0];

/**
 * The declared prop is required and typed, so the call site that forgets it does not compile.
 * `props: ['subject']` is the whole declaration — there is no second place to state the shape.
 */
export type _DeclaredPropIsRequired = Assert<
  ContactModalProps extends { readonly subject: JsonValue } ? true : false
>;

/**
 * An island's props are exactly what it declared. Anything else has no type here, which is what
 * makes `<Modal {…row} />` a compile error before it is the runtime error that names the column.
 */
export type _UndeclaredPropHasNoType = Assert<
  'passwordHash' extends keyof ContactModalProps ? false : true
>;

/**
 * The children are the server-rendered shell and never JSON: they stay `unknown`, so nothing in
 * the type system suggests a component or a handler could travel to the browser inside them.
 */
export type _ChildrenAreNotJson = Assert<
  ContactModalProps['children'] extends JsonValue | undefined ? false : true
>;

/** A value the browser could never receive is not a `JsonValue`, so the prop never type-checks. */
export type _AHandleIsNotJson = Assert<(() => void) extends JsonValue ? false : true>;

const ContactSales: ContactModal = island({
  src: './contact-sales.island.tsx',
  props: ['subject'],
});

/**
 * The pin that a `.ts` file cannot carry: an island used the way every author reaches for it.
 *
 * `island()` returned a plain object node until 1.2.0, and every `<ContactSales />` in an app was
 * TS2786 — "its return type 'IslandNode' is not a valid JSX element" — while `h(ContactSales, …)`
 * compiled, which is why the framework's own island tests never saw it. The configured
 * `JSX.Element` is `solid-js`'s, a type ALIAS and therefore unaugmentable, whose only
 * object-shaped member is `ArrayElement`. `IslandNode` is that array, and this function is what
 * says so in a form `tsc` reads.
 *
 * Not `: JSX.Element` — render must not import `solid-js`. `unknown` is enough: the error lands on
 * the element, never on the return.
 */
export function _IslandIsAJsxComponent(): unknown {
  return (
    <ContactSales subject="pricing">
      <p>the server-rendered shell</p>
    </ContactSales>
  );
}

/**
 * Every key a route may declare a BUDGET for is a key the descriptor projects.
 *
 * Both sides are derived, so neither can move alone: `budgetJs` on `RouteDescriptor` gives `'js'`,
 * and anything `RouteBudget` declares beyond that fails this line by name. `budget.lcp` left the
 * contract with its descriptor field, measured by nothing. `budget.css`, `budget.cls` and
 * `budget.tbt` were declared on the contract for four majors, were
 * flattened away by `registerRoute`, and reached no reader anywhere — so an author writing
 * `budget: { cls: 0.1 }` was ignored in silence while `x verify`'s `budgets` step, the one thing
 * that exists to enforce a budget, reported green. `scripts/declaration-readers.ts` is the rule
 * that finds the class; this is the build error that keeps THIS declaration honest.
 */
type BudgetKeyOf<K> = K extends `budget${infer Rest}` ? Uncapitalize<Rest> : never;

type UnprojectedBudgetKey = Exclude<keyof RouteBudget, BudgetKeyOf<keyof RouteDescriptor>>;

export type _EveryBudgetKeyIsProjected = Assert<
  [UnprojectedBudgetKey] extends [never] ? true : false
>;

/** `<Hole>` is an ordinary JSX component, and its children are a thunk: `unknown`, as a shell's are. */
export const _HoleIsJsx = (): unknown => (
  <Hole fallback={<p>waiting</p>} error={<p>failed</p>}>
    {async () => <p>filled</p>}
  </Hole>
);

// An app's own function over `defineRoute` keeps every check `defineRoute` makes on a page, with the
// types this package already exports.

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

/** Pin the fields on the metadata type, not just extra properties on the callback's return. */
export const _documentMeta = (): RouteConfig =>
  defineRoute({
    render: 'static',
    offline: 'runtime',
    meta: (): Awaited<ReturnType<RouteConfig['meta']>> => ({
      title: 'Gallery',
      description: 'An edge-to-edge gallery.',
      viewport: 'cover',
      colorScheme: 'dark',
    }),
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
