// What `X_GENERATE_CONFLICT` hands back: a command that runs, and that leaves every file on disk as
// its author left it. Never the same run with `--force`: a fix is pasted with no diff in front of
// it, and what stands at that path is somebody's work (`fix-sequence.ts` refuses the shape anywhere).

// why: `node:fs` for the synchronous exists check, as `generate-write.ts` decides a plan by.
import { existsSync } from 'node:fs';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { commentSafe } from './comment-safe';
import { freeNames } from './generate-free-names';
import { quoteArg } from './shell-quote';
import { kebab } from './templates/naming';

/** Files the app owns and a generator splices into, never replaces (`sign-in-runtime.ts`). */
const APP_OWNED_SPLICED: ReadonlySet<string> = new Set([
  'apps/web/runtime.ts',
  'apps/web/runtime.test.ts',
]);

/** A slice's module, `apps/<app>/<surface>/<slice>/…`: its surface directory and its slice. */
const IN_SLICE = /^(?<surface>apps\/[^/]+\/(?:app|site))\/(?<slice>[^/]+)\//;

export interface Conflict {
  readonly root: string;
  /** The file already there, relative to `root`. */
  readonly path: string;
  /** The command line that planned it, every flag included. */
  readonly invocation: string;
  /** The name the caller gave; absent for a caller assembling files itself. */
  readonly name: string | undefined;
}

/** The invocation split at the name, so a fix can hand the same run back under another one. */
function runOf(invocation: string, name: string | undefined) {
  const verb = / (?:g|generate) /.exec(invocation);
  if (name === undefined || verb === null) return undefined;
  const from = verb.index + verb[0].length;
  const space = invocation.indexOf(' ', from);
  if (space <= from) return undefined;
  const head = invocation.slice(0, from - 1);
  const kind = invocation.slice(from, space);
  const rest = invocation.slice(space + 1);
  const [named = '', ...flags] = [quoteArg(name), rest.slice(quoteArg(name).length)];
  const tail = flags.join('');
  // `x g sign-in --password`: an app has one, so no name is on the line to change.
  if (!rest.startsWith(named) || (tail !== '' && !tail.startsWith(' '))) return undefined;
  return { head, kind, flags: tail };
}

/** `path` as the run would write it under `candidate`: the name is the last place it is spelled. */
const pathAs = (path: string, name: string, candidate: string): string => {
  const at = path.lastIndexOf(kebab(name));
  return at === -1
    ? path
    : `${path.slice(0, at)}${candidate}${path.slice(at + kebab(name).length)}`;
};

export function conflictFix({ root, path, invocation, name }: Conflict): string {
  const shown = commentSafe(path);
  // An app-owned file a generator splices into (the port wiring): it already carries this
  // generator's lines, and the template would drop every port and line the app added.
  if (APP_OWNED_SPLICED.has(path)) {
    return `git diff -- ${quoteArg(path)}   # already wired by this generator; forcing it would replace the app's own lines with the template`;
  }
  const run = runOf(invocation, name);
  if (run === undefined || name === undefined) {
    return `git log --oneline -- ${quoteArg(path)}   # ${shown} is already there and is the author's: edit it, or move it aside before this generator writes its own`;
  }
  const { head, kind, flags } = run;
  const { surface = '', slice: held = '' } = IN_SLICE.exec(path)?.groups ?? {};
  const module = path.split('/').at(-1);
  const has = (file: string): boolean => existsSync(join(root, file));
  const own = kebab(name);
  // Every generator writes under `app/` unless told: a slice on `site/` is named with its surface.
  const intoSlice = (into: string): string =>
    `--feature ${quoteArg(into)}${surface.endsWith('/site') ? ' --surface site' : ''}`;
  // `x g policy` on a slice that already declares this very set, its test beside it: an action is
  // the wrong kind. A second set under its own name APPENDS.
  if (kind === 'policy') {
    return `${head} policy ${quoteArg(`${name}-admin`)} ${intoSlice(held)}   # appends a second permission set: ${surface}/${held}/policy.ts already exports ${commentSafe(name)}'s`;
  }
  const holdsEntity = (into: string): boolean => has(`${surface}/${into}/entity.ts`);
  // A resource's files are its slice's, wherever they land (`posts/page.tsx` for `post`), unless
  // the app keeps the slice itself there, under the plural.
  const slice = kind === 'resource' && (holdsEntity(own) || !holdsEntity(held)) ? own : held;
  const entity = holdsEntity(slice);
  // The slice reads its data some other way: the table lands in a slice of its own.
  if (kind === 'entity' && !entity && slice !== own && !has(`${surface}/${own}`)) {
    const rest = flags.replace(/ --feature \S+/, '');
    return `${head} entity ${quoteArg(name)}${rest}   # writes ${surface}/${own}/ beside it: ${shown} is the author's`;
  }
  // An existing slice almost always means the next primitive belongs in it.
  if (module === 'entity.ts' || ((kind === 'resource' || kind === 'entity') && entity)) {
    const into = intoSlice(slice);
    // A read needs the slice's table (X_FEATURE_REQUIRED), so it is offered only beside one.
    const read = entity
      ? `or x g query ${quoteArg(name)} ${into}`
      : `a read needs x g entity ${quoteArg(slice)} ${into} first`;
    return `x g action ${quoteArg(name)} ${into}   # ${read}: ${shown} is the author's`;
  }
  const feature = /(?:^| )--feature ([a-z0-9-]+)(?: |$)/.exec(flags)?.[1];
  const names = freeNames(kind, name, feature);
  const free = names.find((candidate) => !has(pathAs(path, name, candidate))) ?? names.at(-1);
  return `${head} ${kind} ${free ?? own}${flags}   # ${shown} is the author's: name the new one for what it does, or edit that file`;
}
