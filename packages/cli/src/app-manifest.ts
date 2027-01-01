// `x.manifest.json`: the framework's registries projected by `@ultimat3/manifest`. The CLI
// supplies the facts that package cannot reach for itself — the app's name and version, the route
// table, which surface enforces each permission, the locales the app registered, and the error
// codes its source declares.

// why: Bun ships no `Bun.*` path API: `join` builds the host-separator path to `x.manifest.json`.
import { join } from 'node:path';
import { describeActions } from '@ultimat3/action';
import { primitiveRegistrar } from '@ultimat3/core';
import { registeredLocales } from '@ultimat3/i18n';
import { registeredTasks } from '@ultimat3/jobs';
import { sendMailJob } from '@ultimat3/mail';
import type { Manifest, PolicyFact, RouteFact, TaskFact } from '@ultimat3/manifest';
import {
  buildManifest,
  emitManifest,
  frameworkSources,
  MANIFEST_FILENAME,
  readManifest,
} from '@ultimat3/manifest';
import { knownPermissions } from '@ultimat3/policy';
import { describeQueries } from '@ultimat3/query';
import type { RouteDescriptor } from '@ultimat3/render';
import { describePages, routeFor } from '@ultimat3/render';
import { ssrHeaders } from '@ultimat3/render/server';
import { loadApp } from './app-load';
import { AppPackageInvalidError } from './errors';
import type { Finding } from './output';
import { PURGE_JOB_NAME, PURGE_TASK_NAME } from './runtime-purge';

export interface AppManifest {
  readonly manifest: Manifest;
  /** Modules that would not load or register. The manifest describes what did.  */
  readonly findings: readonly Finding[];
}

/**
 * The jobs every role process registers whatever the app imports: `runtime-services.ts` imports
 * `@ultimat3/mail` in every role, and that import declares `mail.send` — so every app's worker
 * runs it, and the manifest records it. Seated here rather than left to an import's side effect:
 * `x manifest`'s module graph never reached the mail barrel and `x verify`'s did, so the same app
 * got two job lists and the `fix:` of `X_MANIFEST_DRIFT` could never clear it.
 */
const RUNTIME_JOBS: Readonly<Record<string, unknown>> = { sendMailJob };

/** Load the app, then describe it. Every command that needs facts goes through here. */
export async function appManifest(root: string): Promise<AppManifest> {
  const loaded = await loadApp(root);
  // At its point of use: every serving role evaluates this module, and the guard projection is
  // facts for the file, never a boot dependency (`serve-graph.test.ts`' ceilings).
  const { builtInGuardCodes, withBuiltInGuardCodes } = await import('./guards-built-in-codes');
  // Through the registrar `defineApi` uses (`define-api.ts`): the declared name wins, and the
  // same handle seated twice is one registration, so a second build of one tree is unchanged.
  primitiveRegistrar('job')(RUNTIME_JOBS);
  const sources = frameworkSources({
    app: await appIdentity(root),
    routes: routeFacts(),
    policies: policyFacts(),
    tasks: taskFacts(),
    // The i18n registry, never a scan of `packages/i18n/catalogs/`: `loadApp` above has already
    // imported every app module, so each `defineCatalogs()` has run and registered its locales.
    // Counting catalog files instead would be a second answer, wrong the day the two disagree.
    locales: registeredLocales(),
    // The shipped guards this app runs built in raise codes its gate emits, as a vendored copy's
    // did: listed, so moving the guard into the framework removes no code from the contract.
    errorCodes: withBuiltInGuardCodes(loaded.errorCodes, await builtInGuardCodes(root)),
  });
  // A running process has declared the retention sweep and `x manifest`'s has not. Left in, the id an
  // unstamped image computes at boot was never the one the committed file hashes to, and
  // `x deploy verify` refused every healthy deploy of an image nobody passed a BUILD_ID.
  const jobs = (sources.jobs ?? []).filter((job) => job.name !== PURGE_JOB_NAME);
  const manifest = buildManifest({ ...sources, jobs });
  return { manifest, findings: loaded.findings };
}

export async function writeAppManifest(root: string, manifest: Manifest): Promise<string> {
  const { path } = await emitManifest({ manifest, path: join(root, MANIFEST_FILENAME) });
  return path;
}

/** The committed contract, or undefined when the app has never generated one. */
export const readAppManifest = async (root: string): Promise<Manifest | undefined> =>
  readManifest(join(root, MANIFEST_FILENAME));

const jsonObject = async (file: Bun.BunFile): Promise<Record<string, unknown> | undefined> => {
  const parsed: unknown = await file.json().catch(() => undefined);
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : undefined;
};

/**
 * Name and version come from `package.json`: the manifest's version gate is a semver gate, so a
 * default of `app@0.0.0` would silently overwrite the compatibility contract with an identity the
 * app never claimed. Every way of not knowing fails here instead.
 */
async function appIdentity(root: string): Promise<{ name: string; version: string }> {
  const path = join(root, 'package.json');
  const file = Bun.file(path);
  if (!(await file.exists())) throw new AppPackageInvalidError({ path, problem: 'does not exist' });
  const parsed = await jsonObject(file);
  if (parsed === undefined)
    throw new AppPackageInvalidError({ path, problem: 'is not a JSON object' });
  const { name, version } = parsed;
  if (typeof name !== 'string')
    throw new AppPackageInvalidError({ path, problem: 'has no string "name"' });
  if (typeof version !== 'string')
    throw new AppPackageInvalidError({ path, problem: 'has no string "version"' });
  return { name, version };
}

type UrlRoute = RouteDescriptor & { readonly surface: 'site' | 'app' | 'api' };

/** `shared/` is a leaf, never a URL — a descriptor there is a file naming mistake, not a route. */
const hasUrl = (route: RouteDescriptor): route is UrlRoute => route.surface !== 'shared';

/** Every page the app serves, as registered: a package's mounted routes beside the files'. */
export const routeFacts = (): readonly RouteFact[] =>
  describePages()
    .filter(hasUrl)
    .map((route) => ({
      url: route.path,
      render: route.mode,
      offline: route.offline,
      hydrate: route.hydrate,
      revalidateTags: route.revalidateTags,
      ...revalidateOf(route),
      surface: route.surface,
      ...budgetOf(route),
      permissions: permissionsOf(route),
      cache: cacheOf(route),
    }));

/**
 * Who the page answers: a mount states every permission its screen decides on, a file's guard is
 * one. No guard is `'public'`, never an empty list — a reader must not have to infer it.
 */
function permissionsOf(route: RouteDescriptor): 'public' | readonly string[] {
  const guard = routeFor(route.path)?.config.policy?.permission;
  const asked = route.mount?.permissions ?? (guard === undefined ? [] : [guard]);
  return asked.length === 0 ? 'public' : [...asked];
}

/**
 * Who may keep the page, read off the header render answers with rather than the declaration: an
 * `ssr` page that declares no `cache` is offered to a CDN unless a guard says otherwise, and only
 * `ssrHeaders` holds that rule. A mounted route has no entry to ask it with.
 */
function cacheOf(route: RouteDescriptor): 'no-store' | 'private' | 'shared' {
  if (route.mode === 'static' || route.mode === 'isr') return 'shared';
  const entry = routeFor(route.path);
  if (route.mode === 'stream' || entry === undefined) return route.personal ? 'no-store' : 'shared';
  const header = ssrHeaders(entry, { buildId: '' })['cache-control'] ?? '';
  if (/\bno-store\b/.test(header)) return 'no-store';
  return /\bprivate\b/.test(header) ? 'private' : 'shared';
}

/** An `isr` route's invalidation and key facts — `onInvalidate` always, the other two as declared. */
function revalidateOf(
  route: RouteDescriptor,
): Pick<RouteFact, 'onInvalidate' | 'maxStale' | 'query'> {
  if (route.mode !== 'isr') return {};
  const maxStale = route.revalidateMaxStale ?? null;
  const query = route.revalidateQuery ?? null;
  return {
    onInvalidate: route.revalidateOnInvalidate ?? 'stale',
    ...(maxStale === null ? {} : { maxStale }),
    ...(query === null ? {} : { query }),
  };
}

function budgetOf(route: RouteDescriptor): { budget?: { js: string } } {
  return route.budgetJs === null ? {} : { budget: { js: route.budgetJs } };
}

/**
 * One permission, N surfaces — `enforcedIn` is that list, derived from the actions and queries
 * that actually assert it rather than declared a second time next to the policy.
 */
export function policyFacts(): readonly PolicyFact[] {
  const enforced = new Map<string, string[]>();
  const add = (permission: string, where: string): void => {
    if (permission.length === 0) return;
    enforced.set(permission, [...(enforced.get(permission) ?? []), where]);
  };
  for (const action of describeActions()) add(action.capability, `action:${action.name}`);
  for (const query of describeQueries()) add(query.capability, `query:${query.name}`);

  return [...new Set([...knownPermissions(), ...enforced.keys()])]
    .sort()
    .map((permission) => ({ permission, enforcedIn: enforced.get(permission) ?? [] }));
}

const taskFacts = (): readonly TaskFact[] =>
  registeredTasks()
    .map((handle) => handle.describe())
    .filter((task) => task.name !== PURGE_TASK_NAME)
    .map((task) => ({ name: task.name, cron: task.cron, tz: task.tz, enqueues: task.jobs }));
