// A scaffolded app that can RUN against this checkout: its `node_modules` holds the workspace's own
// root entries and every `@ultimat3/*` package linked by name, so `bun test` finds the app's
// preload and a boot finds the framework. `typecheckScaffold` needs none of this — `tsc` resolves
// through a paths overlay — but Bun at run time resolves through `node_modules` alone.

// why: Bun has no API for a directory listing with types, a symlink, a recursive mkdir, or a
// symlink-resolving stat.
import { lstatSync, mkdirSync, readdirSync, realpathSync, symlinkSync } from 'node:fs';
// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { isJsonObject, stringField } from '@ultimat3/core';
import { DIR_LINK, workspaceRoot } from './scaffold-typecheck-fixture';

/**
 * One link, idempotent by resolved target: a second call, or a racing worker whose link landed
 * first, is success only when the entry already at `link` is a symlink to `target`. A regular
 * entry, a symlink elsewhere, and a dangling link are collisions this must not wave through —
 * the original error is rethrown so the caller sees the filesystem's own account of the refusal.
 * `stringField` reads `code` off a caught value; a cast or an `in` guard can throw one line before
 * the check that was meant to make it safe (`caught-value-reads.test.ts`).
 */
function linkOnce(target: string, link: string): void {
  try {
    symlinkSync(target, link, DIR_LINK);
  } catch (error) {
    if (stringField(error, 'code') !== 'EEXIST') throw error;
    if (!lstatSync(link).isSymbolicLink()) throw error;
    let resolved: string;
    try {
      resolved = realpathSync(link);
    } catch {
      // A dangling link has no realpath; it is a mismatch, never success.
      throw error;
    }
    if (resolved !== realpathSync(target)) throw error;
  }
}

/** Links the checkout's dependencies and packages under `<dir>/node_modules`. */
export async function linkWorkspace(dir: string): Promise<void> {
  const root = workspaceRoot();
  const modules = join(dir, 'node_modules');
  const scope = join(modules, '@ultimat3');
  mkdirSync(scope, { recursive: true });
  for (const entry of readdirSync(join(root, 'node_modules'))) {
    linkOnce(join(root, 'node_modules', entry), join(modules, entry));
  }
  for (const entry of readdirSync(join(root, 'packages'), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifest = Bun.file(join(root, 'packages', entry.name, 'package.json'));
    if (!(await manifest.exists())) continue;
    const parsed: unknown = await manifest.json();
    const name = isJsonObject(parsed) && typeof parsed['name'] === 'string' ? parsed['name'] : '';
    if (!name.startsWith('@ultimat3/')) continue;
    linkOnce(join(root, 'packages', entry.name), join(scope, name.slice('@ultimat3/'.length)));
  }
}
