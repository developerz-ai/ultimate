// Serialisation and I/O for `x.manifest.json`, plus the drift check `x verify` runs.
//
// The serialiser writes keys in a FIXED order rather than whatever `JSON.stringify` produces,
// so a refactor that reorders a struct literal does not produce a diff. Two-space indent and
// a trailing newline: the file is reviewed by humans and diffed by git.

import { canonicalJson, fingerprint, isJsonObject } from '@ultimat3/core';
import { ManifestDriftError } from './errors';
import type { Manifest } from './schema';
import { isManifest } from './schema';
import { withoutInstants } from './schema-answer';

export const MANIFEST_FILENAME = 'x.manifest.json';

/**
 * Top-level key order. Explicit so the file reads in a sensible order every time.
 *
 * `as const satisfies` and a test that WALKS it, the treatment `ARRAY_SECTIONS` already has
 * (`schema.ts`) — the annotation catches a key that is not on `Manifest`, only a walk catches one
 * that is missing. It was a bare annotation, and `manifestJson` writes these keys and no others
 * while `fingerprint` hashes the whole body: a 14th field added to `Manifest` would have gone into
 * the hash and been dropped from the file, after which `assertNoDrift` refuses every file the
 * command itself writes. `buildId` is the one key left out on purpose (`manifestJson`). Exported
 * for that test alone; deliberately NOT re-exported by `src/index.ts`, because
 * the ORDER is this module's business and a public one would be semver-locked.
 */
export const KEY_ORDER = [
  'manifestVersion',
  'app',
  'routes',
  'entities',
  'actions',
  'queries',
  'channels',
  'admin',
  'mounts',
  'jobs',
  'consumers',
  'subjects',
  'tasks',
  'policies',
  'permissions',
  'locales',
  'errorCodes',
] as const satisfies readonly (keyof Manifest)[];

/**
 * The exact bytes written to disk. Deterministic for a given manifest.
 *
 * Without `buildId`: it hashes every other line, so it was the one line any two changes both
 * rewrote, and two branches that share no fact conflicted in it (#1899). `parseManifest` derives it.
 */
export function manifestJson(manifest: Manifest): string {
  const ordered: Record<string, unknown> = {};
  for (const key of KEY_ORDER) ordered[key] = manifest[key];
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

export interface EmitInput {
  readonly manifest: Manifest;
  /** Defaults to `./x.manifest.json`. */
  readonly path?: string;
  /** `--json`: print to stdout instead of writing. Machine-readable output on everything. */
  readonly stdout?: boolean;
}

export interface EmitResult {
  readonly path: string;
  readonly bytes: number;
  readonly buildId: string;
  /** False when the file already contained these exact bytes. */
  readonly changed: boolean;
}

export async function emitManifest(input: EmitInput): Promise<EmitResult> {
  const path = input.path ?? `./${MANIFEST_FILENAME}`;
  const text = manifestJson(input.manifest);
  // The bytes on disk, never `text.length`: a manifest carries the APP's strings — a locale name,
  // an entity description, a title in the app's own language — and `String.length` counts UTF-16
  // code units, so it under-reports every one of them and over-reports nothing. `agents-md.ts`
  // measures the same quantity the same way.
  const bytes = Buffer.byteLength(text, 'utf8');

  if (input.stdout === true) {
    // stdout is the wire in `--json` mode; nothing else may be written to it — and the write is
    // AWAITED, because a write to a pipe is asynchronous and `process.exit()` throws away whatever
    // is still queued. Unawaited, the largest payload the CLI prints was the one that lost bytes,
    // exactly as `scripts/stdout-truncation.test.ts` documents for the same bug elsewhere.
    await Bun.write(Bun.stdout, text);
    return { path, bytes, buildId: input.manifest.buildId, changed: false };
  }

  const existing = await readIfExists(path);
  // Skip the write when nothing moved: an unchanged mtime keeps file watchers quiet.
  if (existing === text) {
    return { path, bytes, buildId: input.manifest.buildId, changed: false };
  }
  await Bun.write(path, text);
  return { path, bytes, buildId: input.manifest.buildId, changed: true };
}

/** Read and structurally validate a manifest. `undefined` when absent or unparseable. */
export async function readManifest(path?: string): Promise<Manifest | undefined> {
  const text = await readIfExists(path ?? `./${MANIFEST_FILENAME}`);
  return text === undefined ? undefined : parseManifest(text);
}

/**
 * A committed manifest's text, wherever it came from (`git show <rev>:x.manifest.json`), as a
 * `Manifest`: its `buildId` is the hash of the contents, the same one `buildManifest` gives a fresh
 * build of those facts. An older file carries a `buildId` of its own; it is not read.
 */
export function parseManifest(text: string): Manifest | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isJsonObject(parsed)) return undefined;
  const { buildId: _stored, ...body } = parsed;
  const manifest: unknown = { ...body, buildId: fingerprint(body) };
  return isManifest(manifest) ? manifest : undefined;
}

/**
 * Fail if the committed file does not match a freshly built manifest. Drift means an agent
 * reading `x.manifest.json` is reading a description of a program that no longer exists —
 * strictly worse than no manifest at all.
 */
export async function assertNoDrift(input: {
  readonly manifest: Manifest;
  readonly path?: string;
}): Promise<void> {
  const path = input.path ?? `./${MANIFEST_FILENAME}`;
  const onDisk = await readManifest(path);
  if (onDisk === undefined) {
    throw new ManifestDriftError({ path, differences: ['file is missing or unreadable'] });
  }
  // Derived from the contents, never read from the file: a body edited by hand is a different id.
  if (onDisk.buildId === input.manifest.buildId) return;
  if (onDisk.buildId === beforeThisMinor(input.manifest)) return;

  throw new ManifestDriftError({ path, differences: describeDrift(onDisk, input.manifest) });
}

/**
 * The id a build older than `policyTree` and the facts of an answer (`schema-answer.ts`) gave this
 * same code. Such a file is out of date in fields its reader can do without, so an app that only
 * upgraded is not told that its code moved; the next `x manifest` writes them.
 */
function beforeThisMinor({ buildId: _own, ...body }: Manifest): string {
  const noTree = <T extends { readonly policyTree?: unknown }>(facts: readonly T[]) =>
    facts.map(({ policyTree: _tree, ...fact }) => fact);
  return fingerprint({
    ...body,
    actions: noTree(body.actions).map(({ records: _records, ...fact }) => fact),
    queries: noTree(body.queries).map(({ records: _records, single: _single, ...fact }) =>
      fact.rows === undefined ? fact : { ...fact, rows: withoutInstants(fact.rows) },
    ),
    // A channel's `records` is another fact, its own, and older than all of these.
    ...(body.channels === undefined ? {} : { channels: noTree(body.channels) }),
  });
}

/** Which top-level sections moved. Enough to point at the change without dumping the file. */
function describeDrift(onDisk: Manifest, fresh: Manifest): readonly string[] {
  const differences: string[] = [];
  for (const key of KEY_ORDER) {
    if (canonicalJson(onDisk[key]) !== canonicalJson(fresh[key]))
      differences.push(`${key} differs`);
  }
  // A top-level key `KEY_ORDER` does not name moves the hash and no section.
  return differences.length > 0 ? differences : ['a key no section names differs'];
}

/**
 * Whether a manifest's `buildId` hashes its own contents.
 *
 * @deprecated `readManifest` and `parseManifest` derive it, so theirs always does.
 */
export function verifyBuildId(manifest: Manifest): boolean {
  const { buildId, ...body } = manifest;
  return fingerprint(body) === buildId;
}

async function readIfExists(path: string): Promise<string | undefined> {
  const file = Bun.file(path);
  if (!(await file.exists())) return undefined;
  return file.text();
}
