// `AGENTS.md` is a relative symlink to `CLAUDE.md` in the repository root, in each tracked app (by
// the owner's ruling of 2026-11-03) and in each package: one source, so the two files cannot drift,
// under the name each agent loads by itself. Any other symlink in an app root is refused, because
// Windows checks one out as a text file naming its target.

import { describe, expect, setDefaultTimeout, test } from 'bun:test';
// why: Bun.file() follows a link, so only lstat/readlink can say a root entry IS one, and to what.
import { lstat, readlink } from 'node:fs/promises';
// why: Bun ships no path-join API; the checkout is opened with the host's separator.
import { dirname, join } from 'node:path';
import { GATED_APPS } from './lib/gated-apps';
import { REPO_SCAN_TIMEOUT_MS, repoRoot } from './lib/run';

setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);

const LINK = 'AGENTS.md';
const TARGET = 'CLAUDE.md';

/** Every package with a brief: `package-shape` asks each for one, so a new package is in here. */
const PACKAGES = [...new Bun.Glob(`packages/*/${TARGET}`).scanSync({ cwd: repoRoot() })]
  .map((path) => dirname(path))
  .sort();

/** Repo-relative directories that carry the pair: the root, every gated app, every package. */
const DIRS: readonly string[] = ['.', ...GATED_APPS.map((app) => app.dir), ...PACKAGES];

/**
 * What the entry is on this checkout. Git for Windows without `core.symlinks` writes a link as a
 * regular file holding the target's NAME — the index still records mode 120000, so that file is
 * the link, read there; on POSIX it is a regular file only if someone replaced the link.
 */
async function linkState(path: string): Promise<string> {
  const stat = await lstat(path);
  if (stat.isSymbolicLink()) return `-> ${await readlink(path)}`;
  if (process.platform === 'win32' && (await Bun.file(path).text()) === TARGET) {
    return `-> ${TARGET}`;
  }
  return 'regular file';
}

/** A link staged by its mode needs no right to make one: git writes the file out as it can. */
function howToLink(dir: string): string {
  const path = dir === '.' ? LINK : `${dir.replaceAll('\\', '/')}/${LINK}`;
  return [
    `${path} must be a symlink to ${TARGET}. Move anything only it says into ${TARGET}, then`,
    `fix: ln -sf ${TARGET} ${path}`,
    `fix on Windows without the right to make links: git update-index --add --cacheinfo "120000,$(printf ${TARGET} | git hash-object -w --stdin),${path}"`,
  ].join('\n');
}

describe('AGENTS.md', () => {
  test('the packages are read: an empty list would check none', () => {
    expect(PACKAGES).toContain(join('packages', 'core'));
  });

  for (const dir of DIRS) {
    test(`${join(dir, LINK)} is a relative symlink to ${TARGET}`, async () => {
      expect(await linkState(join(repoRoot(), dir, LINK)), howToLink(dir)).toBe(`-> ${TARGET}`);
    });
  }

  test('is the only symlink in a tracked app root', async () => {
    const root = repoRoot();
    const links: string[] = [];
    for (const app of GATED_APPS) {
      const dir = join(root, app.dir);
      for await (const name of new Bun.Glob('*').scan({ cwd: dir, onlyFiles: false, dot: true })) {
        if (name === LINK) continue;
        if ((await lstat(join(dir, name))).isSymbolicLink()) links.push(`${app.dir}/${name}`);
      }
    }
    // fix: replace each with a real copy of its target — a Windows checkout reads only its name.
    expect(links).toEqual([]);
  });
});
