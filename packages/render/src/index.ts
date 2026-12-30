/**
 * The CLIENT half of `@ultimat3/render` — the `route` primitive, the JSX factory, islands, and the
 * tables describing them — kept disjoint from `@ultimat3/render/server` because everything here
 * must bundle for a browser, which the loaders cannot (axiom 6).
 */

/**
 * The route vocabulary is declared once, at tier 0 (`@ultimat3/core`). Its TYPES are re-exported
 * here because `defineRoute`, `MODE_SPECS`, `surfaceAllows` and `RouteDescriptor` take them in
 * their signatures; its VALUES (`RENDER_MODES`, `HYDRATE_STRATEGIES`, `OFFLINE_STRATEGIES`) and
 * `formatBytes` are imported from core by every caller — a value re-export is a second import path
 * (`X_HELPER_COPY`, `bun run flight-copies`). Nor are core's page-meta names (`CLIENT_*_META`)
 * re-published beside the tag writers below.
 */
export type { HydrateStrategy, OfflineStrategy, RenderMode } from '@ultimat3/core';
/** `asset('assets/x.avif')` → the content-hashed URL the site asset surface serves it at. */
export type { AssetExtension, AssetPath } from './asset';
export { ASSET_DIR, asset, assetPathProblem, setAssetResolver } from './asset';
/** The `<meta name="ultimate-path-style">` core's `actionPath` reads — a non-default style only. */
export { clientPathStyleTags } from './client-path-style-tag';
export { clientPinTags } from './client-pins-tag';
/** The `<meta name="ultimate-scope">` core's `pageClient()` reads, on private documents only. */
export {
  clientPersistTags,
  clientScopeTag,
  documentCarriesScope,
} from './client-scope-tag';
/** Where the page's one socket dials, and the worker that hosts it (plan 101, slice 11). */
export type { ClientSyncHead } from './client-sync-tags';
export {
  clientBootTags,
  clientSyncTags,
} from './client-sync-tags';
export { parseTtlMs } from './duration';
export type { RenderErrorCode } from './errors';
export {
  AssetMissingError,
  IslandInvalidError,
  NavigationModalPathInvalidError,
  RouteDuplicateError,
  RouteModeInvalidError,
  RouteNavigationInvalidError,
  RoutePostInvalidError,
} from './errors';
export type {
  HeadRenderers,
  HeadTag,
  HeadTagKind,
  LdRenderer,
  MetaRenderer,
  ThemeFallback,
  ThemeScriptOptions,
} from './head';
export {
  documentBaseline,
  headFromMeta,
  renderHead,
  themeScript,
  themeScriptBody,
} from './head';
export { seoRenderers } from './head-seo';
export type { HoleNode, HoleProps } from './hole';
export { Hole } from './hole';
export type { IslandDirective } from './hydrate';
export {
  emitIslandAttributes,
  emitIslandProps,
  HYDRATE_RUNTIME_BODIES,
  hydrateRuntime,
  hydrateRuntimeBytes,
  IDLE_HYDRATE_TIMEOUT_MS,
  ISLAND_FAILED_ATTRIBUTE,
  ISLAND_MOUNTED_ATTRIBUTE,
} from './hydrate';
export type { IslandComponent, IslandDeclaration, IslandNode, IslandSpec } from './island';
export {
  ISLAND_EXTENSION,
  isIslandNode,
  island,
  islandModuleId,
  isRootedIslandSrc,
  ROOTED_PREFIX,
} from './island';
export type { IslandCollector, IslandCollectorInput } from './island-collector';
export { islandCollector, islandModuleIds } from './island-collector';
export { ISLAND_HOLD_ATTRIBUTE, ISLAND_HOLD_MS, ISLAND_HOLD_REVEAL } from './island-hold';
export type { IslandProps, JsonValue } from './island-props';
export { ISLAND_PROPS_MAX_BYTES } from './island-props';
export { parseByteBudget } from './islands';
export type { JsxComponent, JsxNode, JsxProps } from './jsx';
export { Fragment, h, isJsxNode } from './jsx';
export type { ModeCheckContext, ModeSpec, RouteShape } from './modes';
export {
  assertModeInvariants,
  assertModeShape,
  DEFAULT_ISLAND_JS_BYTES,
  defaultIslandBudget,
  MODE_SPECS,
} from './modes';
/**
 * Navigating from code — through the router when the page has one, the browser's load when not.
 * Kept here for compatibility; an island imports them from `@ultimat3/render/client` (`client.ts`),
 * whose graph does not retain this barrel's `errors.ts` and the code tables behind it.
 */
export type { NavigateToOptions } from './navigation-api';
export { closeModal, navigate, openModal, refresh } from './navigation-api';
/** Client-side navigation over server-rendered documents — `navigation: { client }` surfaces. */
export type { NavigationCache, NavigationCacheOptions } from './navigation-cache';
export { cacheKey, navigationCache } from './navigation-cache';
export type { ModalRoutes, Presentation, PresentationFacts } from './navigation-modal-rules';
export {
  addressOf,
  declaresModal,
  leaveModal,
  modalAddress,
  modalHistory,
  modalLocation,
  NAVIGATION_MODAL_ATTRIBUTE,
  NAVIGATION_MODAL_BODY_ATTRIBUTE,
  NAVIGATION_MODAL_CLOSE_ATTRIBUTE,
  NAVIGATION_MODAL_SKELETON_ATTRIBUTE,
  NAVIGATION_MODALS_META,
  NAVIGATION_PRESENTATION_META,
  parseModalRoutes,
  presentation,
  reserveFor,
} from './navigation-modal-rules';
export type {
  CachedFacts,
  FormFacts,
  FormVerdict,
  LinkFacts,
  LinkVerdict,
  NativeReason,
  PrefetchFacts,
  ResponseFacts,
  ResponseVerdict,
} from './navigation-rules';
export {
  formVerdict,
  linkVerdict,
  mayPrefetch,
  NAVIGATE_EVENT,
  NAVIGATED_EVENT,
  NAVIGATING_ATTRIBUTE,
  NAVIGATION_ERROR_EVENT,
  NAVIGATION_META,
  NAVIGATION_NO_PREFETCH_ATTRIBUTE,
  NAVIGATION_PERSIST_ATTRIBUTE,
  NAVIGATION_RELOAD_ATTRIBUTE,
  responseVerdict,
  reusable,
} from './navigation-rules';
export type { ClientNavigationHead } from './navigation-tags';
export { clientNavigationTags, modalRouteList } from './navigation-tags';
export { scheduleRefresh } from './refresh-idle';
export type {
  MountedRouteInput,
  RegisterRouteInput,
  RouteDescriptor,
  RouteEntry,
  RouteMount,
  RouteMountInput,
  RouteSnapshot,
} from './registry';
export {
  clearRoutes,
  describePages,
  ROUTE_FILENAME,
  registerMountedRoutes,
  registerRoute,
  restoreRoutes,
  routeEntries,
  routeFor,
  routePathFromFile,
  routeSnapshot,
} from './registry';
export type {
  InvalidateMode,
  LoadRequirement,
  PrerenderEntry,
  PrerenderFn,
  PrerenderItem,
  RenderResult,
  RevalidateConfig,
  RouteAlternate,
  RouteBudget,
  RouteCache,
  RouteConfig,
  RouteContext,
  RouteData,
  RouteDefinition,
  RouteGuard,
  RouteLoadAsyncFn,
  RouteLoadFn,
  RouteMetaAsyncFn,
  RouteMetaContext,
  RouteMetaFn,
  RouteParams,
} from './route';
export { defineRoute, isRouteConfig } from './route';
export type { RouteComponent } from './route-component';
export { pageComponentOf } from './route-component';
export { metaContextFor, routeDataFor } from './route-data';
export type {
  ModalReserve,
  RouteModalPrefetch,
  RouteNavigationDeclaration,
  RouteNavigationMode,
} from './route-navigation';
export {
  isModalReserve,
  isRouteNavigation,
  MODAL_RESERVE_MAX_REM,
  MODAL_RESERVE_MIN_REM,
  navigationModeOf,
  navigationPrefetches,
  ROUTE_NAVIGATION_MODES,
} from './route-navigation';
export type { CompiledPattern } from './route-pattern';
export { compilePattern } from './route-pattern';
export type { NoStoreOptions } from './route-status';
export {
  noStore,
  routeKeepsStoredOf,
  routeNoStoreOf,
  routeStatusOf,
  withStatus,
} from './route-status';
export type { WorkerStrategy } from './route-worker';
export { WORKER_STRATEGIES } from './route-worker';
export type { SpeculationRules } from './speculation-rules';
export {
  SPECULATION_RULES_TYPE,
  speculationPattern,
  speculationRulesBody,
  speculationRulesTag,
} from './speculation-rules';
export { STREAM_REVEAL_BODIES } from './stream-scripts';
export type {
  BoundaryRule,
  BoundaryViolation,
  ImportGraph,
  ImportRef,
  RouteSurface,
  Surface,
  SurfaceSpec,
} from './surfaces';
export {
  checkSurfaceBoundary,
  importGraph,
  SURFACE_SPECS,
  surfaceAllows,
  surfaceOf,
} from './surfaces';
export { DETECTED_ZONE_COOKIE, zoneScript, zoneScriptBody } from './zone-script';
