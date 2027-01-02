// Cross-file state pollution, caught at the boundary it crosses and — where a registry can be put
// back — repaired there. `bun test` runs one invocation in ONE process, so a file that leaves a
// process-global registry dirty changes what every file after it sees and the failure lands on an
// innocent suite in another package. What is REPORTED and what is RESTORED are disjoint sets.

import { afterAll } from 'bun:test';
import { knownTags, registeredTiers } from '@ultimat3/cache';
import { configureLocales } from '@ultimat3/i18n';
import type { OnLoadArgs } from 'bun';
import { captureAdminMounts, restoreAdminMounts } from './admin-mount-boundary';
import { isAppRoot } from './app-root';
import { captureDeclarationTables, restoreDeclarationTables } from './declaration-boundary';
import { captureDriverStores, restoreDriverStores } from './driver-store-boundary';
import { RegistryLeakError } from './errors';
import { installedPersister, swapPersister } from './factory-persist';
import { runBoundaryHooks, runFileBoundary } from './file-boundary';
import { type ImportGraph, importGraphReader } from './import-graph';
import { ownEnvironment } from './registry-environment';
import type { ProcessRegistrySnapshot } from './registry-snapshot';
import {
  captureProcessRegistries,
  mergeSnapshots,
  restorePolicyRegistries,
  restoreProcessRegistries,
} from './registry-snapshot';
import { rerunDeclarations } from './rerun-declarations';
import { frameworkDeclarationRegistries } from './rerun-registries';

/**
 * What is REPORTED, and why only these two. Both are BOOT installs — `declareTags` takes the
 * manifest's entity names, `registerTier` takes `app.config.ts`'s tiers — so "empty again when the
 * file ends" is the honest invariant for a test. The entity, job, route and permission registries
 * are not here: `entity()` and `job()` register at module scope, which is how an app declares
 * itself, so a file that leaves them FILLED is idiomatic rather than leaky. A test whose subject is
 * an EMPTY one of those establishes it itself — `isolateEntityRegistry()`.
 *
 * Neither is RESTORED, and for the tag registry that is the same judgement read the other way:
 * `@ultimat3/cache` publishes no un-declare, so there is nothing to put one back WITH. The
 * registries that are restored are `registry-snapshot.ts`'s, and none of them is reported —
 * repairing a state and then failing the run over it would be two answers to one question.
 *
 * **Filled and CLEARED are different questions, and the paragraph above only answers the first.**
 * "Idiomatic to leave filled" says nothing about a file that calls `clear*()`/`reset*()` and takes
 * a module-scope declaration from every file after it — a module evaluates once per process, so the
 * next file's own `import` is a cache hit that declares nothing. `registry-snapshot.ts` repairs that
 * for the rows marked "yes", `declaration-boundary.ts` for those that name it — in this repository's
 * own suites; an app's worker keeps what `loadApp()` registered once. `process-registries.test.ts`
 * holds each row to its ledger:
 *
 *   | registry | reset export | owner | restored? |
 *   |---|---|---|---|
 *   | locales / catalogs | `resetCatalogs` | `@ultimat3/i18n` | yes |
 *   | permissions / roles | `restorePermissions` / `restoreRoles` | `@ultimat3/policy` | yes |
 *   | routes | `clearRoutes` | `@ultimat3/render` | yes — `declaration-boundary.ts` |
 *   | jobs | `resetJobs` / `restoreJobs` | `@ultimat3/jobs` | yes (2026-11) |
 *   | tasks | `restoreTasks` | `@ultimat3/jobs` | yes (22.7) |
 *   | measurement actor | `resetMeasurementActor` | `@ultimat3/core` | yes |
 *   | actions | `resetActions` | `@ultimat3/action` | **no** |
 *   | tool gates | `clearToolGates` | `@ultimat3/action` | yes — `declaration-boundary.ts` (#1787) |
 *   | queries | `resetQueries` | `@ultimat3/query` | **no** |
 *   | models | `resetModels` / `restoreModels` | `@ultimat3/ai` | yes — `declaration-boundary.ts` |
 *   | prompts / agents | `resetPrompts` / `resetAgents` | `@ultimat3/ai` | **no** |
 *   | mails | `resetMails` | `@ultimat3/mail` | **no** |
 *   | entities | `clearRegistry` | `@ultimat3/entity` | no, by decision — `registry-isolation.ts` |
 *
 * Every "no" needs the SAME two halves the two "yes" rows have: a reader and a writer in the owning
 * package (`restorePermissions` was added to `@ultimat3/policy` for exactly this), and one line
 * here. `@ultimat3/action` (`restoreActions`, on `./loader`) and `@ultimat3/mail` (`restoreMails`,
 * `restoreLayouts`) now publish both halves, for the rerun seam (`rerun-registries.ts`);
 * `@ultimat3/query` still publishes a lister and a reset but no restore. Adding a row to the
 * snapshot is a separate decision from having the writer: it changes what every later file sees.
 */
export interface RegistrySample {
  readonly tags: readonly string[];
  readonly tiers: readonly string[];
}

export interface RegistryLeak {
  /** Repo-relative when it can be, so the message names the file an editor opens. */
  readonly file: string;
  readonly tags: readonly string[];
  readonly tiers: readonly string[];
}

export function sampleRegistries(): RegistrySample {
  return { tags: [...knownTags()], tiers: registeredTiers().map((tier) => tier.name) };
}

/**
 * Additions only. A file that DROPS a tier a previous file registered is a different bug and not
 * this one's to report — reporting both here would make the message ambiguous about which file to
 * open.
 */
export function leakBetween(
  file: string,
  before: RegistrySample,
  after: RegistrySample,
): RegistryLeak | undefined {
  const tags = after.tags.filter((name) => !before.tags.includes(name));
  const tiers = after.tiers.filter((name) => !before.tiers.includes(name));
  if (tags.length === 0 && tiers.length === 0) return undefined;
  return { file, tags, tiers };
}

/** `Bun.file(path).text()` answers an absolute path; the message wants the one a reader types. */
const repoRelative = (path: string): string => {
  const root = `${process.cwd()}/`;
  return path.startsWith(root) ? path.slice(root.length) : path;
};

/**
 * The one point at which a file's baseline is honest, and the reason it is not a hook. Measured on
 * Bun 1.3.14 with a `Bun.plugin` load handler and hooks at every scope, the order is:
 *
 *   onLoad → module eval → file `beforeAll` → describe `beforeAll` → preload `beforeEach` → test
 *
 * A preload's `beforeEach` therefore runs AFTER the file's own `beforeAll`, so a `declareTags()`
 * there landed in the baseline and the file read clean — a false green in the guard whose entire
 * job is catching false greens. Appending the sample to the file's own source is what puts it
 * after module evaluation (its environment) and before the first hook the file registers (its own
 * doing). `bun:test` hooks carry no file identity; this loader does.
 */
const BASELINE_HOOK = '__ultimateRegistryLeakBaseline';

/**
 * Appended: the TAG baseline is the file's whole module scope, its body's declarations included.
 * The RESTORE baseline is not — it is taken at `BODY_START_HOOK`, below.
 */
const SAMPLE_BASELINE = `\n;globalThis[${JSON.stringify(BASELINE_HOOK)}]?.();\n`;

/**
 * PREPENDED: `import`s are hoisted, so this runs once the file's whole import graph has evaluated
 * and before its body (measured on Bun 1.4.4) — the start of the window in which the BODY declares
 * (`rerun-declarations.ts`). On line 1 with no newline, so every line number a stack trace or a
 * coverage report names is the file's own.
 *
 * It is also where the RESTORE snapshot is taken, and why there rather than after the body: the
 * imports are the file's environment — a cached module never declares again, so what it declared
 * has to outlive the file — but a `.test.ts` body is imported by no other file, so nothing it
 * declared is anyone's cache hit. Sampled after the body (until 2026-11), every test file's
 * module-scope `definePermissions()` / `defineRoles()` was folded into what each later file on the
 * worker inherited: strict permission checking switched on for files that declared nothing, and
 * `X_ROLE_REDEFINED` in the next file that defined the same role its own way.
 */
const BODY_START_HOOK = '__ultimateBodyStart';
const SAMPLE_BODY_START = `;globalThis[${JSON.stringify(BODY_START_HOOK)}]?.();`;

const hookHost = globalThis as typeof globalThis & {
  [BASELINE_HOOK]?: () => void;
  [BODY_START_HOOK]?: () => void;
};

let installed = false;

/**
 * Called by the test preload, once per process. Idempotent because two preloads reaching it would
 * otherwise register the hooks twice and report every leak twice.
 *
 * Under `--isolate` each file gets its own module registry, so the guard judges that one file and
 * no REGISTRY state carries across — which is correct, not a hole: a file that leaks is still
 * reported against itself. MEMORY did carry across through Bun 1.4.5: the plugin this registers
 * kept every finished file's global object alive for the life of the worker (~57 MB per file
 * measured). Bun 1.5.0, the floor, frees it at the swap (`isolated-plugins.test.ts` measures it).
 */
export function installRegistryLeakGuard(): void {
  if (installed) return;
  installed = true;

  let pending: string | undefined;
  let current:
    | {
        readonly file: string;
        /** Unset until the body ends: a body that threw is restored, never judged for tags. */
        before: RegistrySample | undefined;
        readonly snapshot: ProcessRegistrySnapshot;
        readonly admins: ReturnType<typeof captureAdminMounts>;
        readonly tables: ReturnType<typeof captureDeclarationTables>;
        readonly persister: ReturnType<typeof installedPersister>;
      }
    | undefined;
  const leaks: RegistryLeak[] = [];
  // Everything every earlier file inherited, merged: what a shared worker restores to.
  let accumulated: ProcessRegistrySnapshot | undefined;
  // The locale config before any app code ran — preload time.
  const pristineLocales = JSON.stringify(captureProcessRegistries().locales);
  const inApp = isAppRoot();
  const reruns = rerunDeclarations(frameworkDeclarationRegistries);
  // The preload's own declarations are every file's: no test file's graph reaches the preload.
  const atPreload = captureProcessRegistries();
  const preloadNames = {
    permissions: new Set(atPreload.permissions),
    roles: new Set(Object.keys(atPreload.roles)),
  };
  // What the last boundary put back: a name live at a body's start and absent here was declared
  // by a module THIS file's load evaluated for the first time — its own, whatever the graph says.
  let lastBoundary = atPreload;
  const preloadStores = captureDriverStores();
  const graphOf = importGraphReader();
  let graph: ImportGraph | undefined;

  const close = (): void => {
    if (current === undefined) return;
    const leak =
      current.before === undefined
        ? undefined
        : leakBetween(current.file, current.before, sampleRegistries());
    if (leak !== undefined) leaks.push(leak);
    // The repair, at the only point it is safe: the file is over and the next one has not
    // evaluated yet, so what goes back is exactly what that file inherited — module-scope
    // declarations included, which is the half a plain `resetX()` in a `beforeEach` destroys —
    // and the file's own BODY excluded (`BODY_START_HOOK`).
    //
    // In an APP, declarations are put back as a UNION with what the process holds now (22.7,
    // shared worker): an app module a test imported lazily declared its permissions and roles once,
    // for the life of the worker, and taking them away here would leave every later file without
    // them. The framework repository's own suites keep the exact restore: many of them lean on an
    // EMPTY permission set (no validation), and a test body's declaration must not switch it on for
    // every later file. Tasks go back EXACTLY everywhere: one a test body registered must not fire
    // in the next file's scheduler round. Jobs go back exactly in the framework repository only: in
    // an app, a job a lazily imported module declared is every later file's (it never declares
    // again), and an exact restore left its queue holding a job "nothing registered" (31.25–31.40).
    const live = captureProcessRegistries();
    const merged = inApp ? mergeSnapshots(live, current.snapshot) : current.snapshot;
    // Locales likewise, in one case: the file's baseline still held the framework's pristine
    // config and an app's `defineCatalogs()` ran during the file (a lazily imported catalog
    // module) — that configured the worker for good, since the module will not evaluate again.
    // A test that called `configureLocales()` by hand is undone, as before.
    // Only in an app: there `defineCatalogs()` can only be THE app's catalog module, while the
    // framework repository's own suites define a fixture app's catalogs per test, to be undone.
    const declaredLazily =
      inApp &&
      JSON.stringify(current.snapshot.locales) === pristineLocales &&
      live.catalogDeclarations > current.snapshot.catalogDeclarations;
    const restored = {
      ...merged,
      locales: declaredLazily ? live.locales : current.snapshot.locales,
      tasks: current.snapshot.tasks,
      jobs: inApp ? merged.jobs : current.snapshot.jobs,
    };
    restoreProcessRegistries(restored);
    // To the PRELOAD's notes, never the body's start: a store is noted as its driver is built,
    // and a fixture module that builds one at import noted it for every later file on the worker —
    // whose drift step then read its fixture app as "a store that owns its own schema".
    restoreDriverStores(preloadStores);
    restoreAdminMounts(current.admins);
    // In an app, only the tables marked `inApps` (the island queue): the rest hold what `loadApp()`
    // registered once for the worker's life (routes, the authenticator, storage, channels), and a
    // module the cache will not evaluate again cannot put them back for the next file.
    restoreDeclarationTables(current.tables, inApp);
    // A preload's `usePersister` is in every body's start; a file's own `factoryWorld()` is not.
    swapPersister(current.persister);
    accumulated = mergeSnapshots(accumulated, restored);
    lastBoundary = restored;
    current = undefined;
  };

  // The framework repository's files, on a shared worker, start from THEIR graph's policy
  // declarations (`registry-environment.ts`), put in place before the body runs. An app keeps the
  // union: its tests reach app modules through `loadApp()`, which no static graph shows.
  const narrowed = (
    live: ProcessRegistrySnapshot,
    inherited: ProcessRegistrySnapshot,
  ): ProcessRegistrySnapshot => {
    if (inApp || graph === undefined) return inherited;
    const fresh = (names: readonly string[], before: readonly string[]): Set<string> =>
      new Set(names.filter((name) => !before.includes(name)));
    const kept = {
      permissions: new Set([
        ...preloadNames.permissions,
        ...fresh(live.permissions, lastBoundary.permissions),
      ]),
      roles: new Set([
        ...preloadNames.roles,
        ...fresh(Object.keys(live.roles), Object.keys(lastBoundary.roles)),
      ]),
    };
    // The locale config likewise: an earlier file's import that narrowed it (an app's
    // `defineCatalogs()`) is no environment of this one — unless THIS load moved it.
    const movedNow = JSON.stringify(live.locales) !== JSON.stringify(lastBoundary.locales);
    const locales = movedNow ? live.locales : atPreload.locales;
    const own = { ...inherited, ...ownEnvironment(inherited, graph, kept), locales };
    restorePolicyRegistries(own);
    configureLocales(locales);
    return own;
  };

  // Both called from the file's own source, once per test file. At the body's START everything
  // the file's IMPORT graph registered is its environment, and is what the boundary restores to.
  // At the body's END everything the module scope registered is the TAG baseline — importing an
  // app module is how an app declares its tags — and everything after it is the file's to undo.
  hookHost[BODY_START_HOOK] = () => {
    reruns.bodyStart();
    if (pending === undefined) return;
    const live = captureProcessRegistries();
    accumulated = mergeSnapshots(accumulated, live);
    current = {
      file: pending,
      before: undefined,
      snapshot: narrowed(live, accumulated),
      admins: captureAdminMounts(),
      tables: captureDeclarationTables(),
      persister: installedPersister(),
    };
    pending = undefined;
  };
  hookHost[BASELINE_HOOK] = () => {
    reruns.bodyEnd();
    if (current !== undefined && current.before === undefined) current.before = sampleRegistries();
  };

  // The only signal Bun gives a preload for "a new test file starts": its hooks carry no file. A
  // load handler MUST answer with contents — one that answers `undefined` makes Bun load nothing
  // for the file and the run reports zero tests, silently.
  Bun.plugin({
    name: 'ultimate-registry-leak-guard',
    setup(build) {
      // `.test.tsx` too (#1786): unguarded, such a file was no boundary at all — no per-file
      // database deadline, no restore of the file before it. Its JSX compiles with render's own
      // `transformTsx`, never `loader: 'tsx'`: that is Bun's transform, the one render's loader
      // exists to replace (a link-time `jsxDEV` error from Bun 1.4.3, issue #883), and the first
      // matching handler wins — this one, registered from the preload before render's. Render is
      // loaded only when a `.test.tsx` is, so a pure `.test.ts` run never pays for its graph.
      build.onLoad({ filter: /\.test\.tsx?$/ }, async (args: OnLoadArgs) => {
        // Before the registry restore: an island disposed here still needs its fake DOM.
        await runFileBoundary();
        close();
        pending = repoRelative(args.path);
        // Read before the file evaluates — a body-start hook is synchronous and this is not.
        graph = inApp ? undefined : await graphOf(args.path);
        // `loading` closes the previous file's window first (`fileEnd`).
        reruns.loading(args.path);
        const source = await Bun.file(args.path).text();
        if (!args.path.endsWith('.tsx')) {
          return { contents: `${SAMPLE_BODY_START}${source}${SAMPLE_BASELINE}`, loader: 'ts' };
        }
        const { transformTsx } = await import('@ultimat3/render/server');
        return {
          contents: `${SAMPLE_BODY_START}${transformTsx(source)}${SAMPLE_BASELINE}`,
          loader: 'js',
        };
      });
    },
  });

  afterAll(async () => {
    // The run's LAST file has no boundary after it: its undisposed island mounts end here.
    await runBoundaryHooks();
    reruns.fileEnd();
    close();
    if (leaks.length > 0) throw new RegistryLeakError({ leaks });
  });
}
