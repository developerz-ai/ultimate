// The browser driver's half of `dialogs.ts`: one answerer per SESSION. The page the session opened
// tells it through the library's own event; a tab the site opened, through `cdp-site-tabs.ts`.

import type { SleepClock } from '@ultimat3/core';
import { readStringFrom } from './cdp-arm';
import type { DialogFrames } from './cdp-dialog-frames';
import { dialogFrames } from './cdp-dialog-frames';
import type { CompleteCdpPage } from './cdp-port';
import type { DialogAnswer, DialogRing, PageDialog, ResolvedDialogAnswers } from './dialogs';
import { answerFor, asDialogType, DEFAULT_DIALOG_ANSWERS } from './dialogs';
import { launcherIncomplete } from './error-throws-session';
import { boundedRing, clamped } from './rings';

export interface DialogAnswerer {
  readonly ring: DialogRing;
  /** From now on, for every tab. `on`: where the tab is that the run chose on, asked at each dialog. */
  choose(answers: ResolvedDialogAnswers, on: () => string): void;
  /** Decides one dialog, of the document at `url`, and lists it. */
  answer(type: string, message: string, url: string | undefined): DialogAnswer;
  arm(page: CompleteCdpPage): Promise<void>;
}

/** The library's `Dialog`, read structurally: `accept(text?)` and `dismiss()`. */
interface DialogLike {
  accept(text?: string): Promise<void>;
  dismiss(): Promise<void>;
}

const asDialog = (payload: unknown): DialogLike | undefined => {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const { accept, dismiss } = payload as Partial<DialogLike>;
  return typeof accept === 'function' && typeof dismiss === 'function'
    ? (payload as DialogLike)
    : undefined;
};

export function dialogAnswerer(clock: SleepClock, driver: string): DialogAnswerer {
  const ring = boundedRing<PageDialog>();
  let answers = DEFAULT_DIALOG_ANSWERS;
  let chosenOn = (): string => '';
  let chosen = false;
  let takeOver = (): void => undefined;
  let frames: DialogFrames | undefined;
  const list = (type: string, message: string, answer?: PageDialog['answer']): void =>
    ring.push({
      type: asDialogType(type),
      message: clamped(message),
      ...(answer === undefined ? {} : { answer }),
      at: clock.now().getTime(),
    });
  const answerer: DialogAnswerer = {
    ring,
    choose(next, on): void {
      if (next.promptText !== undefined && frames === undefined) {
        throw launcherIncomplete(driver, ['page.createCDPSession().on']);
      }
      if (!chosen) takeOver();
      answers = next;
      chosenOn = on;
      chosen = true;
    },
    answer(type, message, url): DialogAnswer {
      const said = answerFor(asDialogType(type), answers, url, chosenOn());
      list(type, message, said.answer);
      return said;
    },
    async arm(page): Promise<void> {
      const isShared = (): boolean => (page.listenerCount?.('dialog') ?? 1) > 1;
      const listen = (payload: unknown): void => {
        const dialog = asDialog(payload);
        if (dialog === undefined) return;
        const type = readStringFrom(payload, 'type') ?? '';
        const message = readStringFrom(payload, 'message') ?? '';
        // A launcher that answers dialogs itself has done so since before this driver did, and may
        // still be deciding. It keeps them until the run says otherwise.
        if (!chosen && isShared()) {
          list(type, message);
          return;
        }
        // Caught, never floated: it rejects when the tab is gone or something else answered first.
        const say = ({ answer, promptText }: DialogAnswer): void => {
          (answer === 'dismiss' ? dialog.dismiss() : dialog.accept(promptText)).catch(
            () => undefined,
          );
        };
        if (type !== 'prompt' || answers.promptText === undefined || frames === undefined) {
          say(answerer.answer(type, message, page.url()));
          return;
        }
        // The page's own address is not enough here: a frame of another site inside it asks as well.
        const decide = (url?: string): void => say(answerer.answer(type, message, url));
        frames.asking().then(decide, () => decide());
      };
      page.on('dialog', listen);
      // The first handler to answer is the one that is heard, and a launcher's was there first: it
      // said no while this one listed yes. One that cannot be removed is a run that cannot choose.
      takeOver = () => {
        // With no count nobody knows of another: whatever is there goes, where it can be removed.
        const uncounted = page.listenerCount === undefined && page.removeAllListeners !== undefined;
        if (!uncounted && !isShared()) return;
        if (page.removeAllListeners === undefined) {
          throw launcherIncomplete(driver, ['page.removeAllListeners']);
        }
        page.removeAllListeners('dialog');
        page.on('dialog', listen);
      };
      frames = await dialogFrames(page);
    },
  };
  return answerer;
}
