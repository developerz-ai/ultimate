// What a failed `x deploy` step tells its reader: the exact command to rerun, or, where Docker found
// no such image, the build that makes one. The rerun would only print the same refusal.

import { errorDocsUrl } from '@ultimat3/core';
import type { Finding } from './output';
import { quoteArg } from './shell-quote';

/** Docker's and a registry's ways of saying the image is nowhere: never a network or a disk fault. */
const NO_IMAGE =
  /pull access denied|manifest unknown|manifest for \S+ not found|repository does not exist|no such image/i;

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
  const { role, code, output, note, image, line } = step;
  return {
    code: 'X_DEPLOY_FAILED',
    cause: `role "${role}" step exited ${code}${output === '' ? '' : `: ${output}`}${note}`,
    fix: NO_IMAGE.test(output)
      ? `x build --target docker --tag ${quoteArg(image)}   # then deploy again; an image a registry holds: x deploy --image <its reference>, after docker login`
      : `${line}   # run it directly to see the full output`,
    docs: errorDocsUrl('X_DEPLOY_FAILED'),
  };
}
