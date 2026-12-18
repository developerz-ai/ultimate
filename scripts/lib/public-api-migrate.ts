// A lock entry with no shape — all of a format-1 lock, or a format-2 entry written before every
// declaration had one — cannot be classified. Re-baseline it from the release tags: emit each tag's
// surface, newest first from the lock's own version, and adopt a tag's shape for every symbol whose
// hash it reproduces. One no tag reproduces stays bare — any change to it a break — and `--write`
// marks it `unrecorded`, so the tags are read once. A changed entry the lock judged by its text
// that this tree's reader now shapes (`staleDeclarations`) is re-read the same way, from the tag.

// why: Bun has no recursive mkdir/remove or symlink of its own; node:fs/promises is the only way.
import { mkdir, rm, symlink, unlink } from 'node:fs/promises';
// why: Bun has no tmpdir() of its own; node:os is the only way to find the platform temp root.
import { tmpdir } from 'node:os';
import { timingSafeEqual } from '../../packages/core/src/timing-safe-equal';
import { localBin } from './local-bin';
import { toPosix } from './posix-path';
import type { ApiSymbol } from './public-api-compat';
import type { ApiPackage } from './public-api-emit';
import type { ApiLock, ApiSnapshot } from './public-api-lock';
import { readSurface } from './public-api-surface';
import { run } from './run';

/** How many release tags back a format-1 symbol is looked for: one emit each, ~5 s. */
export const MIGRATION_TAG_DEPTH = 4;

export interface Migrated {
  readonly entries: ApiSnapshot;
  /** The tags whose surface was read. */
  readonly tags: readonly string[];
  /** Symbols still without a shape: no tag read reproduced their hash. */
  readonly unresolved: number;
}

/**
 * `v<version>` and the release tags before it, newest first. A checkout that has not fetched that
 * tag starts at the newest tag below it: the shapes a symbol's hash is matched against are older,
 * never newer, than the lock's version.
 */
export function tagsBelow(tags: readonly string[], version: string): readonly string[] {
  const start = tags.findIndex(
    (tag) => /^v\d+\.\d+\.\d+$/.test(tag) && Bun.semver.order(tag.slice(1), version) <= 0,
  );
  return start === -1 ? [] : tags.slice(start, start + MIGRATION_TAG_DEPTH);
}

/** The release tags `tagsBelow` picks, read from git; none when git answers nothing. */
export async function tagsFrom(root: string, version: string): Promise<readonly string[]> {
  const listed = await run(['git', 'tag', '--list', 'v*', '--sort=-v:refname'], { cwd: root });
  if (!listed.ok) return [];
  return tagsBelow(
    listed.output.split('\n').map((line) => line.trim()),
    version,
  );
}

/** `tag`'s surface: its `packages/` and `tsconfig.base.json` emitted with this tree's modules. */
async function tagSurface(
  root: string,
  tag: string,
  packages: readonly ApiPackage[],
  tsc: string,
): Promise<ApiSnapshot | undefined> {
  const dir = toPosix(`${tmpdir()}/ultimate-public-api-${process.pid}-${tag}`);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const modules = `${dir}/node_modules`;
  try {
    const archive = `${dir}.tar`;
    const paths = ['packages', 'tsconfig.base.json'];
    const made = await run(['git', 'archive', '--format=tar', '-o', archive, tag, '--', ...paths], {
      cwd: root,
    });
    if (!made.ok) return undefined;
    const unpacked = await run(['tar', '-xf', archive, '-C', dir], { cwd: root });
    await rm(archive, { force: true });
    if (!unpacked.ok) return undefined;
    // A junction needs no privilege on Windows; elsewhere the type is ignored.
    await symlink(`${toPosix(root)}/node_modules`, modules, 'junction');
    const present: ApiPackage[] = [];
    for (const pkg of packages) {
      if (await Bun.file(`${dir}/packages/${pkg.dir}/package.json`).exists()) present.push(pkg);
    }
    const surface = await readSurface(dir, present, tsc);
    return surface.ok ? surface.tree : undefined;
  } finally {
    await unlink(modules).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
}

/** Each `<specifier>\u0000<name>` re-baselined from the tags. */
export type LockKey = string;

const keyOf = (specifier: string, name: string): LockKey => `${specifier}\u0000${name}`;

/**
 * Entries the lock recorded as a `declaration` — judged by their text, or by locals it may hold as
 * bare hashes — that CHANGED, and that this tree's reader now shapes as something else: a reader
 * improved since the lock was written. The tag that wrote the lock, re-read with today's shapes,
 * says what the entry was; one unchanged, or still a declaration, is left alone, so no release tag
 * is emitted for it.
 */
export function staleDeclarations(lock: ApiSnapshot, tree: ApiSnapshot): ReadonlySet<LockKey> {
  const stale = new Set<LockKey>();
  for (const [specifier, names] of Object.entries(lock)) {
    for (const [name, recorded] of Object.entries(names)) {
      if (recorded.shape?.kind !== 'declaration') continue;
      const now = Object.hasOwn(tree, specifier) ? tree[specifier]?.[name] : undefined;
      if (now === undefined || timingSafeEqual(now.hash, recorded.hash)) continue;
      if (now.shape === undefined || now.shape.kind === 'declaration') continue;
      stale.add(keyOf(specifier, name));
    }
  }
  return stale;
}

/**
 * The lock's entries with every shape the release tags can supply: for each shapeless entry, and
 * for each `stale` one (`staleDeclarations`).
 */
export async function migrateLock(
  root: string,
  lock: ApiLock,
  packages: readonly ApiPackage[],
  tags?: readonly string[],
  tsc: string = localBin(root, 'tsc'),
  stale: ReadonlySet<LockKey> = new Set(),
): Promise<Migrated> {
  const entries = new Map<string, Record<string, ApiSymbol>>();
  const pending = new Set<string>();
  for (const [specifier, names] of Object.entries(lock.entries)) {
    entries.set(specifier, { ...names });
    for (const [name, one] of Object.entries(names)) {
      if (one.shape === undefined || stale.has(keyOf(specifier, name))) {
        pending.add(keyOf(specifier, name));
      }
    }
  }
  const read: string[] = [];
  for (const tag of tags ?? (await tagsFrom(root, lock.version))) {
    if (pending.size === 0) break;
    const surface = await tagSurface(root, tag, packages, tsc);
    read.push(tag);
    if (surface === undefined) continue;
    for (const key of [...pending]) {
      const [specifier = '', name = ''] = key.split('\u0000');
      const tagged = surface[specifier]?.[name];
      const names = entries.get(specifier);
      if (
        tagged === undefined ||
        names === undefined ||
        !timingSafeEqual(names[name]?.hash ?? '', tagged.hash)
      )
        continue;
      names[name] = tagged;
      pending.delete(key);
    }
  }
  return { entries: Object.fromEntries(entries), tags: read, unresolved: pending.size };
}
