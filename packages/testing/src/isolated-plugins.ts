// The flag that tells this package's preload a `bun test` run is ISOLATED. Through Bun 1.4.5 a
// registered `Bun.plugin` kept every finished file's global alive under `--isolate`, and the
// preload cleared the plugins after each file; from Bun 1.5.0, the floor, the runtime frees them
// at the isolation swap itself, and `isolated-plugins.test.ts` measures that with real test runs.

/**
 * Set by `x test` (`@ultimat3/cli`'s `test-shards.ts`) on every `bun test` it spawns in isolated
 * mode. A preload cannot tell for itself: an isolated file sees the same argv, and a fresh process
 * and env are exactly what isolation looks like from inside.
 */
export const ISOLATED_ENV = 'ULTIMATE_TEST_ISOLATED';

/**
 * @deprecated A no-op from Bun 1.5.0, the floor: the runtime frees each finished file's global at
 * the isolation swap, so there is nothing to release. Delete the call; it answers `false` (no hook
 * installed). A later major deletes it, once the deprecation window has run (`wiki/Stability.md`).
 */
export function releasePluginsAfterIsolatedFile(
  _env?: Readonly<Record<string, string | undefined>>,
  _after?: (hook: () => void) => void,
  _plugin?: { clearAll(): void },
): boolean {
  return false;
}
