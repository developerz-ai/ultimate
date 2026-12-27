// Which ignore file Docker reads for the image an app builds: the one named after the Dockerfile the
// build names, else the root `.dockerignore`. The two image guards carry this file as text, so it
// imports nothing. A Dockerfile is found by the app's own word for it, never by a fixed path.

interface TextFile {
  /** App-root-relative POSIX path. */
  readonly path: string;
  readonly text: string;
}

type BuildTextMemo = (blank: (text: string) => string, text: string, sharedKey?: string) => string;

/** The run's one walk of the app, as every guard is handed it. */
interface Walk {
  files(glob: string): Promise<readonly TextFile[]>;
  memoBlank?: BuildTextMemo;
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
  /(?<![\w-])(\w*file(?:_?path)?)["']?\s*[:=]\s*["'`]?((?:\$\{\{[^}\n]{0,200}\}\}|[^\s"'`,\\])+)/gi;
/** What stands before a path from the app's root: `./`, `../`, `$PWD/`, `${{ github.workspace }}/`. */
const ROOTED = /^(?:(?:\$\{\{ ?github\.workspace ?\}\}|\$\{\w+\}|\$\w+|\$\(pwd\)|\.{1,2})?\/)+/;
/** A path with nothing left to fill in: `$FILE`, the `-` of a stdin and a URL are none. */
const PLAIN = /^[\w.][\w.@+ \t-]*(?:\/[\w.@+ \t-]+)*$/;
/**
 * An image build and what it is handed, to the end of that one command: a `;`, a `&&`, a pipe, a
 * redirection, or the quote a `package.json` script closes with. None of them ends it in quotes.
 */
const IMAGE_BUILD =
  /\b(?:docker|podman|nerdctl|depot|buildah)\s+(?:(?:buildx|image)\s+)?(?:--?[\w-]+(?:[= ][^\s;&|-]\S*)?\s+){0,4}(?:build|bud)\b((?:\$\{\{[^}\n]{0,200}\}\}|(?!"\s*[,}\]])(?:(?<=[\s=]\\?)(?:"[^"\n]*"|'[^'\n]*')|[^\n;&|<>]))*)/g;
/** One word with spaces in it: an expression, or what stands in quotes, to the end where none closes. */
const SPACED = /\$\{\{[^}\n]{0,200}\}\}|"[^"]*"?|'[^']*'?/g;
/** One flag of a build with the value it takes; a switch takes none, and leaves the next word be. */
const FLAG =
  /\s(?:(?:-[qD]|--(?:check|compress|debug|force-rm|load|no-cache|pull|push|quiet|rm|squash))(?=\s|$)|(-[\w-]+)(?:=|\s+)(\S+))/g;
const X_BUILD = /\bx\s+build\b[^\n]*--target[ =]docker\b/;

/** What a build says of a path, from the app's root: `''` is the root, `undefined` one it fills in. */
function pathFrom(written: unknown): string | undefined {
  if (typeof written !== 'string') return undefined;
  const path = `${written}/`.replace(ROOTED, '').replace(/\/{1,2}$/, '');
  return path === '' || PLAIN.test(path) ? path : undefined;
}

/** `path` as found from the app's folder `base`; `undefined` where it leaves the app. */
function pathUnder(base: string | undefined, path: unknown): string | undefined {
  if (base === undefined || typeof path !== 'string' || path.startsWith('/')) return undefined;
  const parts: string[] = [];
  for (const part of `${base}/${path}`.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..' ? parts.pop() === undefined : !PLAIN.test(part)) return undefined;
    if (part !== '..') parts.push(part);
  }
  return parts.join('/');
}

/** A word as it is meant: without its quotes, and with the spaces and tabs `commandOf` held in them. */
const unquoted = (word: string): string =>
  word
    .replaceAll(/^["'`\\]+|["'`\\)]+$/g, '')
    .replaceAll('\0', ' ')
    .replaceAll('\x01', '\t');

/** What a command names: its `-f`, and the last word that is no flag's, `''` where it is the root. */
function commandOf(args: string): { readonly context: string; readonly file: string | undefined } {
  let file: string | undefined;
  // The digit is what is left of a `2>&1`.
  const words = args
    .replaceAll(SPACED, (one) => one.replaceAll(' ', '\0').replaceAll('\t', '\x01'))
    .replace(/\s\d$/, '')
    .replaceAll(FLAG, (_, flag: string | undefined, value: string) => {
      if (flag === '-f' || flag === '--file') file = unquoted(value);
      return ' ';
    });
  return { context: pathFrom(unquoted(words.trim().split(/\s+/).at(-1) ?? '')) ?? '', file };
}

const mapOf = (node: unknown): Readonly<Record<string, unknown>> | undefined =>
  typeof node === 'object' && node !== null && !Array.isArray(node)
    ? (node as Readonly<Record<string, unknown>>)
    : undefined;

/** A file as YAML holds it; as its own text where it is another kind, or the parser refuses it. */
function treeOf({ path, text }: TextFile): unknown {
  try {
    return /\.ya?ml$/.test(path) ? Bun.YAML.parse(text) : text;
  } catch {
    return text;
  }
}

/** The Dockerfiles an app's files say an image is built from. */
export interface Built {
  /** From the app's root, so the image holds the app. */
  readonly named: readonly string[];
  /** From another folder, whose own `.dockerignore` is read: no image of the app. */
  readonly elsewhere: readonly string[];
}

// One command per line, which a `\` joins to the next.
const buildText = (written: string): string =>
  written.replaceAll(/(?:^|\s)#[^\n]*/g, '\n').replaceAll(/\\\r?\n/g, ' ');

/** What these files say is built, a comment's word for one not counted. */
export function builtDockerfiles(builds: readonly TextFile[], memo?: BuildTextMemo): Built {
  const named = new Set<string>();
  const elsewhere = new Set<string>();
  const add = (context: string | undefined, path: string | undefined): void => {
    if (context !== undefined && path) (context === '' ? named : elsewhere).add(path);
  };
  /** A build that names no file takes the `Dockerfile` of its context. */
  const built = (context: string | undefined, file: unknown): void =>
    add(context, file === undefined ? pathUnder(context, 'Dockerfile') : pathFrom(file));
  /** `file:` is a key of much else, so its value is judged by its name; `dockerfile:` says it all. */
  const keyed = (key: string, written: unknown, context: string | undefined): void => {
    const path = pathFrom(written) ?? '';
    if (/^dockerfile/i.test(key) || DOCKERFILE.test(path)) add(context, path);
  };
  const readText = (written: string): void => {
    const text = memo?.(buildText, written, 'x:docker-build-text:v1') ?? buildText(written);
    for (const [, key = '', value] of text.matchAll(KEY)) keyed(key, value, '');
    for (const [, args = ''] of text.matchAll(IMAGE_BUILD)) {
      const { context, file } = commandOf(args);
      built(context, file);
    }
    if (X_BUILD.test(text)) named.add(SCAFFOLDED);
  };
  /** A step of a workflow, or what it is handed: its paths are the app's, its context beside them. */
  const readMap = (map: Readonly<Record<string, unknown>>): void => {
    const context = pathFrom(map['context'] ?? '.');
    for (const [key, value] of Object.entries(map)) {
      if (/file(?:_?path)?$/i.test(key)) keyed(key, value, context);
    }
    const { uses, with: handed } = map;
    if (typeof uses !== 'string' || !/\/build-push-action@/.test(uses)) return;
    const { context: from = '.', file } = mapOf(handed) ?? {};
    built(pathFrom(from), file);
  };
  for (const file of builds) {
    const tree = treeOf(file);
    const services = mapOf(mapOf(tree)?.['services']);
    // Every map and text once: an alias may lead back to the map it stands in.
    const nodes = new Set<unknown>(services === undefined ? [tree] : []);
    for (const node of nodes) {
      if (typeof node === 'string') readText(node);
      if (typeof node !== 'object' || node === null) continue;
      readMap({ ...node });
      for (const child of Object.values(node)) nodes.add(child);
    }
    // A compose file: a context from the file's own folder, a Dockerfile from that context.
    const folder = file.path.split('/').slice(0, -1).join('/');
    for (const service of Object.values(services ?? {})) {
      const build = mapOf(service)?.['build'];
      if (build === undefined) continue;
      const { context = '.', dockerfile = 'Dockerfile' } = mapOf(build) ?? { context: build };
      const from = pathUnder(folder, context);
      add(from, pathUnder(from, dockerfile));
    }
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
  const { named, elsewhere } = builtDockerfiles(await read(BUILDS), walk.memoBlank);
  /** What a build says of a Dockerfile: the app's, or another folder's. Its name says it otherwise. */
  const said = new Map(elsewhere.map((path) => [path, false]));
  for (const path of named) said.set(path, true);
  const files = new Map<string, string>();
  const beside = named.flatMap((path) => [path, `${path}${IGNORE_SUFFIX}`]);
  for (const file of await read([ROOT_IGNORE, ...DOCKERFILES, ...beside])) {
    files.set(file.path, file.text);
  }
  const held = new Set(
    [...files.keys()]
      .map((path) => (path.endsWith(IGNORE_SUFFIX) ? path.slice(0, -IGNORE_SUFFIX.length) : path))
      .filter((path) => said.get(path) ?? DOCKERFILE.test(path)),
  );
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
