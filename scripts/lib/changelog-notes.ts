// One file per change under `docs/changelog/unreleased/`: a `### ` heading per kind and its bullets.
// Two pull requests that each add a file never clash, whatever a release did in between. In one
// shared file they did: the release empties it under every open pull request, and right after it
// every first heading lands at the same place (#1971).

// why: Bun has no lstat, and a link must be told from the file it points at.
import { lstatSync } from 'node:fs';
import { renderFixShellArg } from '../../packages/core/src/error-render';
import { NOTES_DIR, UNRELEASED_PATH } from './changelog-format';
import { BULLET, misfiled, stillPending } from './changelog-pending';
import {
  type Changelog,
  type ChangelogSection,
  type LineOrigin,
  lineOrigin,
  parseChangelog,
  UNRELEASED,
} from './changelog-sections';
import type { Finding } from './log';
import { toPosix } from './posix-path';

export interface Note {
  /** Repo-relative: `docs/changelog/unreleased/form-leaves-the-site.md`. */
  readonly path: string;
  readonly text: string;
}

export interface NotesRead {
  /** In the order of their names, numbers by value. */
  readonly notes: readonly Note[];
  /** What else lies in the folder: read by nothing, so a note in it would never reach a release. */
  readonly strays: readonly string[];
}

const NAME = /^[^/.][^/]*\.md$/;
/** Says what a note looks like, and keeps the folder there when a release has taken every note. */
const README = `${NOTES_DIR}/README.md`;
/** What a file browser or an editor leaves. `.gitignore` names them, so git would never show one. */
const LITTER = /^\.DS_Store$|\.sw[op]$/;

/** Whether `path` (repo-relative) is a change's note. */
export const isNote = (path: string): boolean =>
  path !== README &&
  path.startsWith(`${NOTES_DIR}/`) &&
  NAME.test(path.slice(NOTES_DIR.length + 1));

/** Every note under `root`. A link is a stray: the release would publish whatever it points at. */
export async function readNotes(root: string): Promise<NotesRead> {
  let names: string[];
  try {
    const all = { cwd: `${root}/${NOTES_DIR}`, dot: true, onlyFiles: false };
    names = [...new Bun.Glob('*').scanSync(all)].map(toPosix);
  } catch {
    // No folder is no note.
    return { notes: [], strays: [] };
  }
  const notes: Note[] = [];
  const strays: string[] = [];
  for (const name of names.sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))) {
    const path = `${NOTES_DIR}/${name}`;
    if (isNote(path) && lstatSync(`${root}/${path}`).isFile()) {
      notes.push({ path, text: await Bun.file(`${root}/${path}`).text() });
    } else if (path !== README && !LITTER.test(name)) strays.push(path);
  }
  return { notes, strays };
}

/** An address in full, or a place on the page itself: what a link still leads to from another folder. */
const LEADS_FROM_ANYWHERE = /^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i;

/** What the release would lose, misfile or break: each such line, a note that says nothing, each stray. */
export function noteFindings({ notes, strays }: NotesRead): readonly Finding[] {
  return [
    ...notes.flatMap((note) =>
      note.text.trim() === ''
        ? [lost(note.path, 'is empty')]
        : [...misfiled(note.path, note.text.split('\n')), ...brokenLinks(note)],
    ),
    ...strays.map((path) => lost(path, 'is not a regular `.md` file, and nothing reads it')),
  ];
}

/** Each link by a path: it is read from this folder, and the release moves the note one up. */
function brokenLinks({ path, text }: Note): readonly Finding[] {
  const targets = new Set<string>();
  Bun.markdown.render(text, {
    link: (children, { href }) => {
      if (!LEADS_FROM_ANYWHERE.test(href)) targets.add(href);
      return children;
    },
  });
  const lines = text.split('\n');
  return [...targets].map((target) => ({
    code: 'X_DOC_CHANGELOG_SECTION_INVALID',
    cause: `${path} links ${target}, a path from this folder, and the release moves the note to docs/changelog/, where it leads nowhere`,
    fix: `grep -n -- '](' ${renderFixShellArg(path, '<note>')}   # write the address in full: https://github.com/developerz-ai/ultimate/wiki/<Page>#<heading>`,
    at: `${path}:${lines.findIndex((line) => line.includes(target)) + 1}`,
  }));
}

const lost = (path: string, said: string): Finding => ({
  code: 'X_DOC_CHANGELOG_SECTION_INVALID',
  cause: `${path} ${said}, so no release would say what it is there for`,
  fix: 'cat docs/changelog/unreleased/README.md   # what a note looks like: write it so, or remove the entry the finding names',
  at: path,
});

/**
 * The pending section with every note in it: the shared file's lines first, then each note's, less
 * what is in `shipped` already. Each line keeps the place it is from.
 */
export function withNotes(
  shared: ChangelogSection | undefined,
  notes: readonly Note[],
  shipped: ReadonlySet<string>,
): ChangelogSection | undefined {
  if (notes.length === 0) return shared;
  const lines = [...(shared?.lines ?? [])];
  const from = (shared?.line ?? 0) + 1;
  const origins: LineOrigin[] = lines.map((_, at) => ({ file: UNRELEASED_PATH, line: from + at }));
  for (const note of notes) {
    for (const [at, line] of stillPending(note.text, shipped).split('\n').entries()) {
      lines.push(line);
      origins.push({ file: note.path, line: at + 1 });
    }
  }
  const whole = parseChangelog(['# Unreleased', ...lines].join('\n'), UNRELEASED_PATH)[0];
  return whole === undefined ? shared : { ...whole, line: shared?.line ?? whole.line, origins };
}

/** Every file that still holds a pending note, the shared one included. */
export function pendingPaths(changelog: Changelog): readonly string[] {
  const section = changelog.find((one) => one.version === UNRELEASED);
  if (section === undefined) return [];
  const held = section.lines.flatMap((line, at) =>
    BULLET.test(line) ? [lineOrigin(section, at).file] : [],
  );
  return [...new Set(held)];
}
