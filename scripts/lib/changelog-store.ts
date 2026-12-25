// Where the changelog LIVES, read as one list: pending notes are one file per change under
// `docs/changelog/unreleased/`, and what `docs/changelog/unreleased.md` still holds; each release's
// are `docs/changelog/X.Y.Z.md`, and `CHANGELOG.md` is the index, never read for a note. Every rule
// reads `loadChangelog`, so no rule can read one place while the release writes the other.

import { CHANGELOG_PATH, UNRELEASED_PATH } from './changelog-format';
import { type Note, type NotesRead, readNotes, withNotes } from './changelog-notes';
import { shippedBullets, stillPending } from './changelog-pending';
import { type Changelog, parseChangelog, UNRELEASED } from './changelog-sections';
import { toPosix } from './posix-path';

/** One file per release, named by its version. */
export const CHANGELOG_DIR = 'docs/changelog';
const VERSION_FILE = /^(\d+)\.(\d+)\.(\d+)\.md$/;

/** The file a release's notes live in, repo-relative. */
export const versionFile = (version: string): string => `${CHANGELOG_DIR}/${version}.md`;

export interface ChangelogFile {
  /** Repo-relative, `/`-spelt: `docs/changelog/31.3.0.md`. */
  readonly path: string;
  readonly text: string;
}

/** `[major, minor, patch]` of a version file's name, or undefined for any other name. */
export const fileVersion = (path: string): readonly number[] | undefined => {
  const match = VERSION_FILE.exec(path.slice(path.lastIndexOf('/') + 1));
  return match === null ? undefined : match.slice(1, 4).map((part) => Number.parseInt(part, 10));
};

/** Newest first, numerically — `10.0.0` above `9.0.0`; a name that is no version sorts last. */
export function newestFirst(a: string, b: string): number {
  const left = fileVersion(a) ?? [-1, -1, -1];
  const right = fileVersion(b) ?? [-1, -1, -1];
  for (let index = 0; index < 3; index += 1) {
    const delta = (right[index] ?? 0) - (left[index] ?? 0);
    if (delta !== 0) return delta;
  }
  return a.localeCompare(b);
}

/**
 * Pure: the notes no release file holds yet, those of `unreleased` and of each change's own file as
 * one section, then every version file's sections, newest first.
 */
export function assembleChangelog(
  unreleased: string,
  files: readonly ChangelogFile[],
  notes: readonly Note[] = [],
): Changelog {
  const shipped = shippedBullets(files.map((file) => file.text));
  const shared = parseChangelog(stillPending(unreleased, shipped), UNRELEASED_PATH).find(
    (section) => section.version === UNRELEASED,
  );
  const pending = withNotes(shared, notes, shipped);
  const released = [...files]
    .sort((a, b) => newestFirst(a.path, b.path))
    .flatMap((file) => parseChangelog(file.text, file.path));
  return pending === undefined ? released : [pending, ...released];
}

export interface ChangelogRead extends NotesRead {
  /** CHANGELOG.md, empty when absent. */
  readonly index: string;
  /** `docs/changelog/unreleased.md`, empty when absent. */
  readonly unreleased: string;
  readonly files: readonly ChangelogFile[];
}

/** The index, the pending notes, shared and by change, and every release file, from disk. */
export async function readChangelogFiles(root: string): Promise<ChangelogRead> {
  const text = (path: string): Promise<string> =>
    Bun.file(`${root}/${path}`)
      .text()
      .catch(() => '');
  const files: ChangelogFile[] = [];
  const scanned = (() => {
    try {
      return [...new Bun.Glob('*.md').scanSync({ cwd: `${root}/${CHANGELOG_DIR}` })];
    } catch {
      // No directory is no release yet: the rules that need one say so (`indexFindings`).
      return [];
    }
  })();
  for (const name of scanned) {
    const path = `${CHANGELOG_DIR}/${toPosix(name)}`;
    if (path === UNRELEASED_PATH) continue;
    files.push({ path, text: await Bun.file(`${root}/${path}`).text() });
  }
  return {
    index: await text(CHANGELOG_PATH),
    unreleased: await text(UNRELEASED_PATH),
    files: files.sort((a, b) => newestFirst(a.path, b.path)),
    ...(await readNotes(root)),
  };
}

/** Every changelog section in the repository at `root`, newest first. */
export async function loadChangelog(root: string): Promise<Changelog> {
  const { unreleased, files, notes } = await readChangelogFiles(root);
  return assembleChangelog(unreleased, files, notes);
}
