// The steps that check what only the framework repository ships. In an app they are not a skip
// the strict floor makes the app explain — they do not apply — so an app's `x.verify.json` needs
// no `skip` why for them, and one it carries is a warning to drop, never red.

// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { APP_CONFIG_FILE } from '@ultimat3/core';
import { msg } from './messages';
import type { VerifyStepName } from './verify-step';
import type { StrictFloor } from './verify-strict';
import { skipWhy } from './verify-strict';

/** `roadmap` reads `docs/idea/14-roadmap.md`, which no app ships (`verify-checks.ts`). */
export const FRAMEWORK_ONLY_STEPS: readonly VerifyStepName[] = ['roadmap'];

/** Whether `step` is one an app never runs, and `root` is an app. */
export const notApplicableHere = async (root: string, step: VerifyStepName): Promise<boolean> =>
  FRAMEWORK_ONLY_STEPS.includes(step) && (await Bun.file(join(root, APP_CONFIG_FILE)).exists());

/** The warning for a why the app wrote for a step it never runs: stale, and only a commit drops it. */
export const notApplicableWarnings = (
  floor: StrictFloor | undefined,
  step: VerifyStepName,
): readonly string[] =>
  skipWhy(floor, step) === undefined ? [] : [msg('cli.verify.waiverNotApplicable', { step })];
