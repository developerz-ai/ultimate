// The committed framework manifest's shape, its exact bytes on disk, and how two of them differ.
// Split from the generator so the file contract stays pure — no glob, no repo root, nothing a test
// has to build a fake tree for. Mirrors @ultimat3/manifest's emit.ts, which does this same job for
// an app's x.manifest.json.

import { canonicalJson } from '@ultimat3/core';

export interface FrameworkManifest {
  readonly version: 1;
  readonly buildId: string;
  readonly tiers: Readonly<Record<string, readonly string[]>>;
  readonly packages: readonly {
    readonly name: string;
    readonly version: string;
    readonly tier: number;
    readonly private: boolean;
  }[];
  readonly errorCodes: readonly FrameworkErrorCode[];
}

/**
 * One declared `X_*` code. `owner` is a package's directory name, or `scripts` for a code only
 * this repo's own gate throws — the field is not called `package` because that was true only
 * while the scanner read one filename per package, and a code declared in `scripts/boundaries.ts`
 * has an owner but no package. `at` is where the declaration is, so the answer to "where does
 * this come from?" is in the file rather than one grep away.
 */
export interface FrameworkErrorCode {
  readonly code: string;
  readonly owner: string;
  readonly at: string;
}

/** What `buildId` is computed over: the whole manifest except `buildId` itself. */
export type FrameworkManifestBody = Omit<FrameworkManifest, 'buildId'>;

/**
 * Top-level key order in the file. Fixed, so reordering a struct literal is not a diff. No `buildId`:
 * it hashes every other line, so any two branches that touched the file conflicted in it (#1899).
 */
export const KEY_ORDER: readonly (keyof FrameworkManifestBody)[] = [
  'version',
  'tiers',
  'packages',
  'errorCodes',
];

/** The exact bytes on disk: two-space indent and a trailing newline, because git diffs this file. */
export function frameworkManifestJson(manifest: FrameworkManifest): string {
  const ordered: Record<string, unknown> = {};
  for (const key of KEY_ORDER) ordered[key] = manifest[key];
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

/**
 * Content hash of the whole body — tiers and package versions included, so any fact that moves
 * moves the hash. Excludes `buildId` itself and runs over the canonical form, so a reader derives it
 * from the file alone, which holds none.
 *
 * The full 64-hex-char sha256, never a prefix: this file is committed and machine-read, and a
 * truncated digest is a collision the drift gate would read as "fresh" — two different trees
 * sharing one `buildId`, with nothing in the file to tell them apart.
 */
export function contentHash(body: FrameworkManifestBody): string {
  const hasher = new Bun.CryptoHasher('sha256');
  hasher.update(canonicalJson(body));
  return hasher.digest('hex');
}

/**
 * Read and structurally check the committed file, its `buildId` derived from its contents.
 * `undefined` when absent or unparseable.
 */
export async function readFrameworkManifest(path: string): Promise<FrameworkManifest | undefined> {
  const file = Bun.file(path);
  if (!(await file.exists())) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(await file.text());
  } catch {
    return undefined;
  }
  if (!isFrameworkManifestBody(parsed)) return undefined;
  const { buildId: _stored, ...body } = parsed;
  return { ...body, buildId: contentHash(body) };
}

function isFrameworkManifestBody(
  value: unknown,
): value is FrameworkManifestBody & { readonly buildId?: unknown } {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    record['version'] === 1 &&
    typeof record['tiers'] === 'object' &&
    record['tiers'] !== null &&
    Array.isArray(record['packages']) &&
    Array.isArray(record['errorCodes'])
  );
}

/**
 * Which top-level sections of the committed manifest no longer describe the code; `[]` is fresh.
 * Sections rather than a byte diff: enough to point at what moved without dumping the file.
 */
export function manifestDrift(
  onDisk: FrameworkManifest | undefined,
  fresh: FrameworkManifest,
): readonly string[] {
  if (onDisk === undefined) return ['file is missing or unreadable'];
  const differences = KEY_ORDER.filter(
    (key) => canonicalJson(onDisk[key]) !== canonicalJson(fresh[key]),
  ).map((key) => `${key} differs`);
  // A key `KEY_ORDER` does not name moves the hash and no section.
  if (differences.length === 0 && onDisk.buildId !== fresh.buildId)
    return ['a key no section names differs'];
  return differences;
}
