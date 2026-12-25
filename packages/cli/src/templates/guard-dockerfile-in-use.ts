// Which ignore file Docker reads for the image an app builds: the one named after the Dockerfile the
// build names, else the root `.dockerignore`. The two image guards carry this file as text, so it
// imports nothing. A Dockerfile is found by the app's own word for it, never by a fixed path.

interface TextFile {
  /** App-root-relative POSIX path. */
  readonly path: string;
  readonly text: string;
}

/** The run's one walk of the app, as every guard is handed it. */
interface Walk {
  files(glob: string): Promise<readonly TextFile[]>;
}

/** The ignore file read, and what is not certain about it. */
export interface IgnoreFile {
  /** App-root-relative POSIX path. */
  readonly path: string;
  readonly text: string;
  /** Empty when the app settles which one it is; else the words a finding ends on. */
  readonly doubt: string;
}

/** What `x build --target docker` builds, and so the one read where the app names several. */
const SCAFFOLDED = 'docker/Dockerfile';
const ROOT_IGNORE = '.dockerignore';
const IGNORE_SUFFIX = '.dockerignore';
const DOCKERFILE = /(?:^|\/)(?:Dockerfile(?:\.[\w-]+)*|[\w.-]+\.[Dd]ockerfile)$/;

/** Where a Dockerfile sits. One deeper is found by its name in a build. */
const DOCKERFILES = ['*ockerfile*', '*/*ockerfile*', 'docker/**/*ockerfile*'];
/** Where an app says how its image is built. */
const BUILDS = [
  '.github/workflows/*.{yml,yaml}',
  '.github/actions/*/action.{yml,yaml}',
  '.gitlab-ci.yml',
  'package.json',
  '*.{yml,yaml,toml}',
  '{bin,deploy,docker,scripts}/*.{sh,ts,yml,yaml}',
];

/** `-f x`, `--file=x`, and the keys `file:`, `dockerfile:`, `dockerfilePath =`, `DOCKERFILE:`. */
const NAMED =
  /(?<![\w-])(?:-f|--file|\w*file(?:_?path)?["']?\s*[:=])[\s=]*\\?["'`]?((?:\$\{\{[^}\n]*\}\}|[^\s"'`,\\])+)/gi;
/** What stands before a path from the app's root: `./`, `../`, `$PWD/`, `${{ github.workspace }}/`. */
const ROOTED = /^(?:(?:\$\{\{[^}]*\}\}|\$\{\w+\}|\$\w+|\$\(pwd\)|\.{1,2})?\/)+/;
const DOCKER_BUILD = /\bdocker\s+(?:buildx\s+|image\s+)?build\b[^\n]*/g;
const X_BUILD = /\bx\s+build\b[^\n]*--target[ =]docker\b/;

/** The Dockerfiles these files say an image is built from, a comment's word for one not counted. */
export function namedDockerfiles(builds: readonly TextFile[]): readonly string[] {
  const named = new Set<string>();
  for (const build of builds) {
    const text = build.text.replaceAll(/(?:^|\s)#[^\n]*/g, '\n').replaceAll(/\\\r?\n/g, ' ');
    for (const [, written = ''] of text.matchAll(NAMED)) {
      const path = written.replace(ROOTED, '');
      if (DOCKERFILE.test(path)) named.add(path);
    }
    for (const [command] of text.matchAll(DOCKER_BUILD)) {
      if (!/\s(?:-f|--file)\b/.test(command)) named.add('Dockerfile');
    }
    if (X_BUILD.test(text)) named.add(SCAFFOLDED);
  }
  return [...named].sort();
}

/**
 * The ignore file of the Dockerfile the app builds from: the one a build names, else the only one
 * there is. Where neither settles it, `docker/Dockerfile`'s, with the doubt said. `undefined` when
 * the app builds no image, or builds it with no ignore file.
 */
export async function ignoreFileInUse(walk: Walk): Promise<IgnoreFile | undefined> {
  const read = async (globs: readonly string[]): Promise<readonly TextFile[]> =>
    (await Promise.all(globs.map((glob) => walk.files(glob)))).flat();
  const named = namedDockerfiles(await read(BUILDS));
  const files = new Map<string, string>();
  const beside = named.flatMap((path) => [path, `${path}${IGNORE_SUFFIX}`]);
  for (const file of await read([ROOT_IGNORE, ...DOCKERFILES, ...beside])) {
    files.set(file.path, file.text);
  }
  const held = new Set<string>();
  for (const path of files.keys()) {
    const dockerfile = path.endsWith(IGNORE_SUFFIX) ? path.slice(0, -IGNORE_SUFFIX.length) : path;
    if (DOCKERFILE.test(dockerfile)) held.add(dockerfile);
  }
  const built = named.filter((path) => held.has(path));
  const ignoreOf = (path: string): string | undefined =>
    [`${path}${IGNORE_SUFFIX}`, ROOT_IGNORE].find((ignore) => files.has(ignore));
  const asked = (built.length > 0 ? built : [...held].sort()).filter((path) => ignoreOf(path));
  const path = ignoreOf(asked.includes(SCAFFOLDED) ? SCAFFOLDED : (asked[0] ?? ''));
  if (asked.length === 0 || path === undefined) return undefined;
  const settled = asked.every((dockerfile) => ignoreOf(dockerfile) === path);
  const why =
    built.length > 0
      ? `the app builds from both ${asked.join(' and ')}`
      : `no workflow, compose file or script says whether the image is built from ${asked.join(' or ')}`;
  return {
    path,
    text: files.get(path) ?? '',
    doubt: settled ? '' : ` (judged by ${path}: ${why})`,
  };
}
