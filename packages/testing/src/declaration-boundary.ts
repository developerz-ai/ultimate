// The module-scope declaration tables `registry-snapshot.ts` does not hold (realtime's channels,
// action's tool gates, mcp's remote servers and recipes), put back at each test file's boundary to
// what its body inherited. Read through the module cache, never imported: an unloaded package has
// nothing to restore.

import type { ToolGate } from '@ultimat3/action';
import type {
  AuthenticatorOptions,
  configureAuthenticator,
  configuredAuthenticator,
  configuredCredentialTtlMs,
  configuredReauthFailureLimitMs,
  resetAuthenticator,
} from '@ultimat3/http';
import type { Channel } from '@ultimat3/realtime';
import type { RouteSnapshot, restoreRoutes, routeSnapshot } from '@ultimat3/render';
import { loaded } from './per-test-reset';

/** One table: where it lives, how to read it, and the exact restore its owner publishes. */
export interface DeclarationTable {
  /** `<package>/<file under src>` — the row `process-registries.test.ts` holds to the source. */
  readonly owner: string;
  /** `undefined` while the owner is unloaded. */
  capture(): unknown;
  /** Called with a defined snapshot only. */
  restore(snapshot: unknown): void;
  /**
   * Restored in an app's suite too. Required, so a new table decides: in an app most hold what
   * `loadApp()` registered once for the worker's life, which a cached module cannot put back.
   */
  readonly inApps: boolean;
}

/** `tool-gate.ts` read by path: `clearToolGates` is `resetActions`' half, on no barrel. */
interface ToolGateModule {
  readonly gatedToolNames: () => readonly string[];
  readonly toolGateFor: (name: string) => ToolGate | undefined;
  readonly registerToolGate: (names: readonly string[], gate: ToolGate) => void;
  readonly knownToolNames: () => readonly string[];
  readonly noteToolNames: (names: readonly string[]) => void;
  readonly clearToolGates: () => void;
}

interface ToolGateSnapshot {
  readonly gates: readonly (readonly [string, ToolGate])[];
  readonly noted: readonly string[];
}

interface ChannelModule {
  readonly registeredChannels: () => readonly Channel[];
  readonly restoreChannels: (declared: readonly Channel[]) => void;
}

interface RouteModule {
  readonly routeSnapshot: typeof routeSnapshot;
  readonly restoreRoutes: typeof restoreRoutes;
}

/** `@ultimat3/ai`'s catalogue, restated: `ai` is reached dynamically only, never type-imported. */
interface ModelModule {
  readonly registeredModels: () => readonly unknown[];
  readonly restoreModels: (specs: readonly unknown[]) => void;
}

interface HooksModule {
  readonly configureAuthenticator: typeof configureAuthenticator;
  readonly configuredAuthenticator: typeof configuredAuthenticator;
  readonly configuredCredentialTtlMs: typeof configuredCredentialTtlMs;
  readonly configuredReauthFailureLimitMs: typeof configuredReauthFailureLimitMs;
  readonly resetAuthenticator: typeof resetAuthenticator;
}

interface AuthenticatorSlot {
  readonly authenticate: ReturnType<typeof configuredAuthenticator>;
  readonly ttl: number | undefined;
  readonly limit: number | undefined;
}

/** `@ultimat3/mcp`'s shapes, restated: `testing` neither depends on nor type-imports the package. */
interface RecipeModule {
  readonly servedRecipes: () => ReadonlySet<string>;
  readonly resetServedRecipes: () => void;
  readonly noteServedRecipes: (names: readonly string[]) => void;
}
/** `@ultimat3/storage`'s registry, restated: `testing` does not depend on the package. */
interface StorageModule {
  readonly definedStorage: () => unknown;
  readonly resetStorage: () => void;
}

interface RemoteModule {
  readonly declaredMcpServers: () => ReadonlyMap<string, unknown>;
  readonly restoreDeclaredMcpServers: (servers: ReadonlyMap<string, unknown>) => void;
}

const found = new Map<string, string>();

/**
 * A loaded module whose path ends in `suffix` and that exports every name in `shape`. For a
 * package `testing` cannot resolve (not a dependency): the cache is scanned until it is seen,
 * then the path is kept. The shape check is what keeps an app's own `packages/mcp/src/` out.
 */
function cachedModule<M>(suffix: string, shape: readonly string[]): M | undefined {
  const known = found.get(suffix);
  if (known !== undefined) return require.cache[known]?.exports as M | undefined;
  for (const [path, entry] of Object.entries(require.cache)) {
    if (!path.replaceAll('\\', '/').endsWith(suffix)) continue;
    const exports = entry?.exports as Record<string, unknown> | undefined;
    if (exports === undefined || !shape.every((name) => typeof exports[name] === 'function')) {
      continue;
    }
    found.set(suffix, path);
    return exports as M;
  }
  return undefined;
}

const channelModule = (): ChannelModule | undefined => {
  const path = loaded('@ultimat3/realtime', 'channel-registry.ts');
  return path === undefined ? undefined : (require(path) as ChannelModule);
};

interface IslandModule {
  readonly clearDeclaredIslands: () => void;
}

const toolGateModule = (): ToolGateModule | undefined => {
  const path = loaded('@ultimat3/action', 'tool-gate.ts');
  return path === undefined ? undefined : (require(path) as ToolGateModule);
};

const islandModule = (): IslandModule | undefined => {
  const path = loaded('@ultimat3/render', 'island.ts');
  return path === undefined ? undefined : (require(path) as IslandModule);
};

const routeModule = (): RouteModule | undefined => {
  const path = loaded('@ultimat3/render', 'registry.ts');
  return path === undefined ? undefined : (require(path) as RouteModule);
};

const modelModule = (): ModelModule | undefined => {
  const path = loaded('@ultimat3/ai', 'models.ts');
  return path === undefined ? undefined : (require(path) as ModelModule);
};

const hooksModule = (): HooksModule | undefined => {
  const path = loaded('@ultimat3/http', 'hooks.ts');
  return path === undefined ? undefined : (require(path) as HooksModule);
};

const STORAGE_SHAPE = ['definedStorage', 'defineStorage', 'resetStorage'] as const;
const storageModule = (): StorageModule | undefined =>
  cachedModule<StorageModule>('/storage/src/storage.ts', STORAGE_SHAPE);

const RECIPE_SHAPE = ['servedRecipes', 'resetServedRecipes', 'noteServedRecipes'] as const;
const REMOTE_SHAPE = ['declaredMcpServers', 'restoreDeclaredMcpServers'] as const;
const recipeModule = (): RecipeModule | undefined =>
  cachedModule<RecipeModule>('/mcp/src/recipe-links.ts', RECIPE_SHAPE);
const remoteModule = (): RemoteModule | undefined =>
  cachedModule<RemoteModule>('/mcp/src/remote-tools.ts', REMOTE_SHAPE);

/** Every table the boundary restores. A new module-scope registry joins here, with its restore. */
export const DECLARATION_TABLES: readonly DeclarationTable[] = [
  {
    // One file's `site/` route was a later fixture app's `budgets` red (`X_STYLES_GLOBAL_MISSING`
    // in `mcp-host-tools.test.ts`): `documentSurfaces()` reads the whole route table.
    owner: '@ultimat3/render/registry.ts',
    inApps: false,
    capture: () => routeModule()?.routeSnapshot(),
    restore: (snapshot) => routeModule()?.restoreRoutes(snapshot as RouteSnapshot),
  },
  {
    // Not a table but a queue: `island()` declarations wait for the next `defineRoute` to drain
    // them. One left by a file's last test was the next file's first route's island
    // (`registry-mounted.test.ts` read `islands: ['card']`, from `island.test.ts`). None outlives
    // its file, whatever the body inherited — in an app too: boot drains its own, so an undrained
    // one is always a test's.
    owner: '@ultimat3/render/island.ts',
    inApps: true,
    capture: () => (islandModule() === undefined ? undefined : true),
    restore: () => islandModule()?.clearDeclaredIslands(),
  },
  {
    owner: '@ultimat3/ai/models.ts',
    inApps: false,
    capture: () => modelModule()?.registeredModels(),
    restore: (snapshot) => modelModule()?.restoreModels(snapshot as readonly unknown[]),
  },
  {
    // A slot, not a table: one file's `configureAuthenticator` answered every later file's socket
    // upgrade with its resolver — `role-sync-dev-origin.test.ts` read 401 where it wanted 101.
    owner: '@ultimat3/http/hooks.ts',
    inApps: false,
    capture: (): AuthenticatorSlot | undefined => {
      const module = hooksModule();
      return module === undefined
        ? undefined
        : {
            authenticate: module.configuredAuthenticator(),
            ttl: module.configuredCredentialTtlMs(),
            limit: module.configuredReauthFailureLimitMs(),
          };
    },
    restore: (snapshot) => {
      const module = hooksModule();
      if (module === undefined) return;
      const { authenticate, ttl, limit } = snapshot as AuthenticatorSlot;
      if (authenticate === undefined) return module.resetAuthenticator();
      const options: AuthenticatorOptions = {
        ...(ttl === undefined ? {} : { credentialTtlMs: ttl }),
        ...(limit === undefined ? {} : { reauthFailureLimitMs: limit }),
      };
      module.configureAuthenticator(authenticate, options);
    },
  },
  {
    // A slot with a reset and no setter: a body that installed storage over NONE is undone; one
    // that replaced an inherited registry cannot be put back and is left (no exact writer exists).
    // One file's `defineStorage({ disks: { assets } })` was every later boot's `appDeclared()`.
    owner: '@ultimat3/storage/storage.ts',
    inApps: false,
    capture: () => {
      const module = storageModule();
      return module === undefined ? undefined : { storage: module.definedStorage() };
    },
    restore: (snapshot) => {
      const module = storageModule();
      if (module === undefined) return;
      if ((snapshot as { readonly storage: unknown }).storage === undefined) module.resetStorage();
    },
  },
  {
    // One file's `mcpConfirmations` was a later file's MCP call answering
    // `X_MCP_CONFIRMATION_PENDING` (#1785, #1787): the gate is keyed by tool name, process-wide.
    owner: '@ultimat3/action/tool-gate.ts',
    inApps: false,
    capture: (): ToolGateSnapshot | undefined => {
      const module = toolGateModule();
      if (module === undefined) return undefined;
      const gates = module.gatedToolNames().flatMap((name) => {
        const gate = module.toolGateFor(name);
        return gate === undefined ? [] : [[name, gate] as const];
      });
      return { gates, noted: module.knownToolNames() };
    },
    restore: (snapshot) => {
      const module = toolGateModule();
      if (module === undefined) return;
      const { gates, noted } = snapshot as ToolGateSnapshot;
      module.clearToolGates();
      for (const [name, gate] of gates) module.registerToolGate([name], gate);
      module.noteToolNames(noted);
    },
  },
  {
    owner: '@ultimat3/realtime/channel-registry.ts',
    inApps: false,
    capture: () => channelModule()?.registeredChannels(),
    restore: (snapshot) => {
      const module = channelModule();
      if (module !== undefined) module.restoreChannels(snapshot as readonly Channel[]);
    },
  },
  {
    owner: '@ultimat3/mcp/recipe-links.ts',
    inApps: false,
    capture: () => {
      const served = recipeModule()?.servedRecipes();
      return served === undefined ? undefined : [...served];
    },
    restore: (snapshot) => {
      const module = recipeModule();
      if (module === undefined) return;
      module.resetServedRecipes();
      module.noteServedRecipes(snapshot as readonly string[]);
    },
  },
  {
    owner: '@ultimat3/mcp/remote-tools.ts',
    inApps: false,
    capture: () => {
      const declared = remoteModule()?.declaredMcpServers();
      return declared === undefined ? undefined : new Map(declared);
    },
    restore: (snapshot) => {
      const module = remoteModule();
      if (module === undefined) return;
      module.restoreDeclaredMcpServers(snapshot as ReadonlyMap<string, unknown>);
    },
  },
];

/** Each table's contents now, in `DECLARATION_TABLES` order; `undefined` for an unloaded owner. */
export function captureDeclarationTables(): readonly unknown[] {
  return DECLARATION_TABLES.map((table) => table.capture());
}

/**
 * Exactly `snapshots` again — in an app's suite, the `inApps` tables only. A table whose owner was
 * not loaded at the capture is left alone: what it holds was declared by a module this file loaded
 * lazily, at module scope — a cached module never declares again, so taking it away would cost
 * every later file that imports it.
 */
export function restoreDeclarationTables(snapshots: readonly unknown[], inApp: boolean): void {
  DECLARATION_TABLES.forEach((table, index) => {
    const snapshot = snapshots[index];
    if (snapshot !== undefined && (table.inApps || !inApp)) table.restore(snapshot);
  });
}
