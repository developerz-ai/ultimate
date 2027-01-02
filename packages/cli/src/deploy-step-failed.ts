// What a failed `x deploy` step tells its reader: the exact command to rerun, or, where Docker found
// no image to run, the build that makes one or the login that reaches it. The rerun would only print
// the same refusal.

import { errorDocsUrl } from '@ultimat3/core';
import type { Finding } from './output';
import { quoteArg } from './shell-quote';

/** Docker's and a registry's ways of saying the image is nowhere: never a network or a disk fault. */
const NO_IMAGE = /manifest unknown|manifest for \S+ not found|no such image: /i;
/** One text for two faults: nobody made that image, or this machine may not see it. */
const DENIED = /pull access denied|no pull access/i;

/** The registry `image` names, `''` for Docker Hub's, `undefined` for a name of this machine alone. */
function registryOf(image: string): string | undefined {
  const slash = image.indexOf('/');
  if (slash === -1) return undefined;
  const first = image.slice(0, slash);
  return /[.:]/.test(first) || first === 'localhost' ? first : '';
}

const REFERENCE = /^(.+?)(?::([\w.-]+))?(?:@(.+))?$/;

/** What Docker may write in front of a name that has no registry, by what `registryOf` answers for it. */
const hubOf = (registry: string | undefined): string => {
  if (registry === undefined) return '(?:docker\\.io/library/)?';
  return registry === '' ? '(?:docker\\.io/)?' : '';
};

/**
 * Whether Docker's words are about `image`: it leaves the tag out or names it, and may spell out the
 * registry a name without one is pulled from. Any other path in front is another image, as is another
 * tag of the repository: this build makes neither.
 */
function names(output: string, image: string): boolean {
  const [, repository = image, tag, content] = REFERENCE.exec(image) ?? [];
  const mentions = output.matchAll(
    new RegExp(
      `(?<![\\w./-])${hubOf(registryOf(repository))}${RegExp.escape(repository)}(?::([\\w.-]+))?(?:@(\\w+:\\w+))?(?![\\w./-])`,
      'g',
    ),
  );
  // Docker spells a reference with neither as the `latest` it means.
  const own = tag ?? (content === undefined ? 'latest' : undefined);
  return [...mentions].some(
    ([, said, pinned]) =>
      (said === undefined || said === own) && (pinned === undefined || pinned === content),
  );
}

/**
 * The build that makes `image`. One named by digest is made by no build: Docker refuses a digest as
 * a tag, and a build has a digest of its own. So that one is built under its name and its tag, and
 * `byTag` deploys it by them.
 */
function buildOf(image: string): { readonly build: string; readonly byTag?: string } {
  const [, repository = image, tag, content] = REFERENCE.exec(image) ?? [];
  const named = quoteArg(
    content === undefined ? image : tag === undefined ? repository : `${repository}:${tag}`,
  );
  const build = `x build --target docker --tag ${named}`;
  return content === undefined ? { build } : { build, byTag: `x deploy --image ${named}` };
}

function fixOf({ output, image, line }: FailedStep): string {
  const rerun = `${line}   # run it directly to see the full output`;
  if (!names(output, image)) return rerun;
  const { build, byTag } = buildOf(image);
  const registry = registryOf(image);
  if (DENIED.test(output) && registry !== undefined) {
    const login = registry === '' ? 'docker login' : `docker login ${quoteArg(registry)}`;
    const pushed = byTag === undefined ? build : `${build}, then ${byTag}`;
    return `${login}   # then deploy again; an image nobody pushed there yet: ${pushed}`;
  }
  return NO_IMAGE.test(output) || DENIED.test(output)
    ? `${build}   # then ${byTag ?? 'deploy again'}; an image a registry holds: x deploy --image <its reference>`
    : rerun;
}

export interface FailedStep {
  readonly role: string;
  readonly code: number;
  /** The last line the step printed, `''` for none. */
  readonly output: string;
  /** What else the step left behind, spelled as a clause, or `''`. */
  readonly note: string;
  readonly image: string;
  /** The failed command, with the environment it ran with. */
  readonly line: string;
}

/**
 * What a failed start-first roll could not undo. The unhealthy replicas it created are stopped and
 * removed; when that cleanup fails too, the containers it names are still running beside the old
 * ones, and saying nothing would leave an operator rerunning a deploy over them unaware.
 */
export const cleanupNote = (outcome: {
  readonly ok: false;
  readonly cleanup?: { readonly code: number; readonly command: readonly string[] } | undefined;
}): string =>
  outcome.cleanup === undefined
    ? ''
    : `; its cleanup \`${outcome.cleanup.command.map(quoteArg).join(' ')}\` exited ${outcome.cleanup.code}, so the containers it names are still running — stop and remove them before rerunning`;

export function stepFailed(step: FailedStep): Finding {
  const { role, code, output, note } = step;
  return {
    code: 'X_DEPLOY_FAILED',
    cause: `role "${role}" step exited ${code}${output === '' ? '' : `: ${output}`}${note}`,
    fix: fixOf(step),
    docs: errorDocsUrl('X_DEPLOY_FAILED'),
  };
}
