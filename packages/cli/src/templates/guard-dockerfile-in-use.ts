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

/** The keys `file:`, `dockerfile:`, `dockerfilePath =` and `DOCKERFILE:`, whatever file they are in. */
const KEY =
  /(?<![\w-])\w*file(?:_?path)?["']?\s*[:=]\s*["'`]?((?:\$\{\{[^}\n]{0,200}\}\}|[^\s"'`,\\])+)/gi;
/** `-f x` and `--file=x`, read inside an image build alone: `test -f docker/Dockerfile` is none. */
const FILE_FLAG = /\s(?:-f|--file)[\s=]+\\?["'`]?((?:\$\{\{[^}\n]{0,200}\}\}|[^\s"'`,\\])+)/;
/** What stands before a path from the app's root: `./`, `../`, `$PWD/`, `${{ github.workspace }}/`. */
const ROOTED = /^(?:(?:\$\{\{[^}]{0,200}\}\}|\$\{\w+\}|\$\w+|\$\(pwd\)|\.{1,2})?\/)+/;
/**
 * An image build and what it is handed, to the end of that one command: a `;`, a `&&`, a pipe, a
 * redirection, or the quote a `package.json` script closes with.
 */
const IMAGE_BUILD =
  /\b(?:docker|podman|nerdctl|depot|buildah)\s+(?:(?:buildx|image)\s+)?(?:--?[\w-]+(?:[= ][^\s;&|-]\S*)?\s+){0,4}(?:build|bud)\b((?:\$\{\{[^}\n]{0,200}\}\}|(?!"\s*[,}\]])[^\n;&|<>])*)/g;
/** A folder of the app, as a build is handed it for its context. */
const FOLDER = /^(?:\.\/)?\w[\w.-]*(?:\/[\w.-]+)*\/?$/;
const X_BUILD = /\bx\s+build\b[^\n]*--target[ =]docker\b/;

/** The folder a build takes for its context, when it says one that is not the app's root. */
function otherContext(args: string): string | undefined {
  // The digit is what is left of a `2>&1`.
  const words = args
    .replace(/\s\d$/, '')
    .split(/\s+/)
    .map((word) => word.replaceAll(/^["'`\\]+|["'`\\)]+$/g, ''))
    .filter((word) => word !== '');
  if (words.some((word) => `${word}/`.replace(ROOTED, '') === '')) return undefined;
  const last = words.at(-1) ?? '';
  // After a flag it may be that flag's value: `docker build "$DIR" -t app` says nothing here.
  const value = /^--?[\w-]+$/.test(words.at(-2) ?? '');
  return !value && FOLDER.test(last) ? last.replaceAll(/^\.\/|\/$/g, '') : undefined;
}

/** The Dockerfiles an app's files say an image is built from. */
export interface Built {
  /** From the app's root, so the image holds the app. */
  readonly named: readonly string[];
  /** From another folder, whose own `.dockerignore` is read: no image of the app. */
  readonly elsewhere: readonly string[];
}

/** What these files say is built, a comment's word for one not counted. */
export function builtDockerfiles(builds: readonly TextFile[]): Built {
  const named = new Set<string>();
  const elsewhere = new Set<string>();
  for (const build of builds) {
    // One command per line: a `\` joins the next, and so does a flag that opens it (folded YAML).
    const text = build.text
      .replaceAll(/(?:^|\s)#[^\n]*/g, '\n')
      .replaceAll(/\\\r?\n|\r?\n[ \t]+(?=--?[a-z])/g, ' ');
    for (const [, written = ''] of text.matchAll(KEY)) {
      const path = written.replace(ROOTED, '');
      if (DOCKERFILE.test(path)) named.add(path);
    }
    for (const [, args = ''] of text.matchAll(IMAGE_BUILD)) {
      const context = otherContext(args);
      const path = FILE_FLAG.exec(args)?.[1]?.replace(ROOTED, '');
      if (context !== undefined) elsewhere.add(path ?? `${context}/Dockerfile`);
      else if (path === undefined) named.add('Dockerfile');
      else if (DOCKERFILE.test(path)) named.add(path);
    }
    if (X_BUILD.test(text)) named.add(SCAFFOLDED);
  }
  return {
    named: [...named].sort(),
    elsewhere: [...elsewhere].filter((path) => !named.has(path)).sort(),
  };
}

/**
 * The ignore file of the Dockerfile the app builds from: the one a build names, else the only one
 * there is. Where neither settles it, `docker/Dockerfile`'s, with the doubt said. `undefined` when
 * the app builds no image from its root, or builds it with no ignore file.
 */
export async function ignoreFileInUse(walk: Walk): Promise<IgnoreFile | undefined> {
  const read = async (globs: readonly string[]): Promise<readonly TextFile[]> =>
    (await Promise.all(globs.map((glob) => walk.files(glob)))).flat();
  const { named, elsewhere } = builtDockerfiles(await read(BUILDS));
  const files = new Map<string, string>();
  const beside = named.flatMap((path) => [path, `${path}${IGNORE_SUFFIX}`]);
  for (const file of await read([ROOT_IGNORE, ...DOCKERFILES, ...beside])) {
    files.set(file.path, file.text);
  }
  const held = new Set<string>();
  for (const path of files.keys()) {
    const dockerfile = path.endsWith(IGNORE_SUFFIX) ? path.slice(0, -IGNORE_SUFFIX.length) : path;
    if (DOCKERFILE.test(dockerfile) && !elsewhere.includes(dockerfile)) held.add(dockerfile);
  }
  const built = named.filter((path) => held.has(path));
  const ignoreOf = (path: string): string | undefined =>
    [`${path}${IGNORE_SUFFIX}`, ROOT_IGNORE].find((ignore) => files.has(ignore));
  const candidates = built.length > 0 ? built : [...held].sort();
  const asked = candidates.filter((path) => ignoreOf(path));
  const path = ignoreOf(asked.includes(SCAFFOLDED) ? SCAFFOLDED : (asked[0] ?? ''));
  if (asked.length === 0 || path === undefined) return undefined;
  // One with no ignore file is a doubt as well: its image holds what these rules keep out.
  const settled = candidates.every((dockerfile) => ignoreOf(dockerfile) === path);
  const why =
    built.length > 0
      ? `the app builds from both ${candidates.join(' and ')}`
      : `no workflow, compose file or script says whether the image is built from ${candidates.join(' or ')}`;
  return {
    path,
    text: files.get(path) ?? '',
    doubt: settled ? '' : ` (judged by ${path}: ${why})`,
  };
}
