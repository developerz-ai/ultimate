// The offline drivers' half of `dialogs.ts`. Nothing here runs a script, so a dialog is RECORDED:
// raised as its page loads, or by the click it names, and answered by the rule a browser's is.

import type { SleepClock } from '@ultimat3/core';
import type { DialogRing, PageDialog, ResolvedDialogAnswers } from './dialogs';
import { answerFor, DEFAULT_DIALOG_ANSWERS } from './dialogs';
import type { PageRecording } from './recording';
import { boundedRing } from './rings';

export interface OfflineDialogs {
  readonly ring: DialogRing;
  answer(answers: ResolvedDialogAnswers, on: () => string): void;
  /** `clicked`: every spelling of what was clicked, or nothing for the page's own load. */
  raise(page: PageRecording, clicked?: readonly string[]): void;
}

export function offlineDialogs(clock: SleepClock): OfflineDialogs {
  const ring = boundedRing<PageDialog>();
  let answers = DEFAULT_DIALOG_ANSWERS;
  let chosenOn = (): string => '';
  return {
    ring,
    answer(next, on): void {
      answers = next;
      chosenOn = on;
    },
    raise(page, clicked): void {
      for (const { type, message, on } of page.dialogs ?? []) {
        if (on === undefined ? clicked !== undefined : clicked?.includes(on) !== true) continue;
        const { answer } = answerFor(type, answers, page.url, chosenOn());
        ring.push({ type, message, answer, at: clock.now().getTime() });
      }
    },
  };
}
