// The gate's test discovery minus what git ignores. A test file under `tmp/`, a scratch checkout or
// a vendored copy is not the app's suite: one app's gate ran a git-ignored copy of its tree for 20
// minutes. Git is asked, never `.gitignore` parsed here: nested files, negations and the global
// excludes are git's rules, and a second reading of them would drift from the first.

/** Bounded like every other probe the gate spawns: a wedged git must not hold the step. */
const CHECK_IGNORE_TIMEOUT_MS = 30_000;

/**
 * `paths` (root-relative) without the ones `git check-ignore` reports. Only an untracked file can be
 * ignored — git never reports a tracked one — so a committed test under an ignored directory still
 * runs. Outside a work tree, with no `git`, or on any failure of git itself, nothing is dropped:
 * running a file too many costs time, and dropping a real test costs the verdict.
 */
export async function withoutGitIgnored(
  root: string,
  paths: readonly string[],
): Promise<readonly string[]> {
  if (paths.length === 0) return paths;
  const ignored = await gitIgnored(root, paths);
  return ignored.size === 0 ? paths : paths.filter((path) => !ignored.has(path));
}

/**
 * Asked beside the paths: an app root an enclosing checkout ignores (a scaffold under its `tmp/`)
 * has EVERY file reported, which says nothing about which of them are the app's suite. The root
 * directory ITSELF (`.`), never a file in it as a proxy: a repo ignoring `/package.json` ignores
 * the manifest and not the root, and cancelled every exclusion.
 */
const ROOT_SENTINEL = '.';

async function gitIgnored(root: string, paths: readonly string[]): Promise<ReadonlySet<string>> {
  try {
    const asked = paths.includes(ROOT_SENTINEL) ? paths : [...paths, ROOT_SENTINEL];
    const proc = Bun.spawn(['git', 'check-ignore', '--stdin', '-z'], {
      cwd: root,
      stdin: new Blob([`${asked.join('\0')}\0`]),
      stdout: 'pipe',
      stderr: 'ignore',
      timeout: CHECK_IGNORE_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    // 0: some are ignored; 1: none are; anything else (128: not a work tree) is no answer.
    if (code !== 0) return new Set();
    const ignored = new Set(out.split('\0').filter((path) => path !== ''));
    return ignored.has(ROOT_SENTINEL) ? new Set() : ignored;
  } catch {
    return new Set();
  }
}
