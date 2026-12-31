// JavaScript dialogs, driver-blind: what was asked, what it was answered, and the answers a run may
// choose. A dialog nobody answers holds the whole page: on Chrome 159 one `alert()` hung the click
// that raised it and every call after it, until the watchdog ended the run two minutes later. So
// one is answered the moment it opens, unless the launcher's own code listens: then it is theirs.

import type { Secret } from '@ultimat3/core';
import { isSecret, revealSecret } from '@ultimat3/core';
import type { Ring } from './rings';

export type DialogType = 'alert' | 'confirm' | 'prompt' | 'beforeunload';

/** One dialog, as `page.dialogs()` lists it. On some sites the alert IS the error report. */
export interface PageDialog {
  readonly type: DialogType;
  readonly message: string;
  /** Absent when the launcher's own code listens for dialogs: whether it answered is not known. */
  readonly answer?: 'accept' | 'dismiss' | undefined;
  readonly at: number;
}

export type DialogRing = Ring<PageDialog>;

/**
 * What the next dialogs are answered. An `alert` has one button and no row. Left out, a question
 * is answered NO: a run that did not expect it must not agree to it.
 */
export interface DialogAnswers {
  /** Default `'dismiss'`. */
  readonly confirm?: 'accept' | 'dismiss' | undefined;
  /** Default `'dismiss'`. The text is typed into the dialog and never read back out of it. */
  readonly prompt?: 'dismiss' | { readonly accept: string | Secret } | undefined;
  /** "Leave this page?" Default `'accept'`: the run is the one that navigated. */
  readonly beforeunload?: 'accept' | 'dismiss' | undefined;
}

/** What a driver is handed: every row answered, no `Secret`. `promptText` is what a prompt gets. */
export interface ResolvedDialogAnswers {
  readonly confirm: 'accept' | 'dismiss';
  readonly prompt: 'accept' | 'dismiss';
  readonly promptText?: string | undefined;
  readonly beforeunload: 'accept' | 'dismiss';
}

export const DEFAULT_DIALOG_ANSWERS: ResolvedDialogAnswers = {
  confirm: 'dismiss',
  prompt: 'dismiss',
  beforeunload: 'accept',
};

export function resolveDialogAnswers(answers: DialogAnswers): ResolvedDialogAnswers {
  const prompt = answers.prompt ?? 'dismiss';
  return {
    confirm: answers.confirm ?? DEFAULT_DIALOG_ANSWERS.confirm,
    beforeunload: answers.beforeunload ?? DEFAULT_DIALOG_ANSWERS.beforeunload,
    ...(prompt === 'dismiss'
      ? { prompt }
      : {
          prompt: 'accept',
          promptText: isSecret(prompt.accept) ? revealSecret(prompt.accept) : prompt.accept,
        }),
  };
}

/** One dialog's answer. `promptText` rides only on an accepted prompt. */
export interface DialogAnswer {
  readonly answer: 'accept' | 'dismiss';
  readonly promptText?: string | undefined;
}

/** A document with no origin of its own (`data:`, `file:`) is of one site with itself alone. */
const siteOf = (url: string): string => {
  const origin = URL.canParse(url) ? new URL(url).origin : 'null';
  return origin === 'null' ? url : origin;
};

/**
 * The one decision both kinds of driver make. What a prompt is told is for the site the run is `on`,
 * where it chose the answers: a tab or a frame of another one, `asking` as well, is told no, and so
 * is one the browser does not name.
 */
export const answerFor = (
  type: DialogType,
  answers: ResolvedDialogAnswers,
  asking: string | undefined,
  on: string,
): DialogAnswer => {
  if (type === 'alert') return { answer: 'accept' };
  const answer = answers[type];
  if (type !== 'prompt' || answer === 'dismiss') return { answer };
  return asking !== undefined && siteOf(asking) === siteOf(on)
    ? { answer, promptText: answers.promptText }
    : { answer: 'dismiss' };
};

export interface OwnSite {
  /** The run chose its answers here. */
  chosen(): void;
  /** `go`, a `goto()` of the run's: a prompt of the page it lands on is asked while that still loads. */
  going<T>(go: () => Promise<T>): Promise<T>;
  now(): string;
}

/**
 * Where the run took a tab itself, by `goto()` or by choosing its answers there. A page that leads the
 * tab on to another site, by a link or by script, does not take what a prompt is told along.
 */
export function ownSite(url: () => string): OwnSite {
  let at: string | undefined;
  return {
    chosen(): void {
      at = url();
    },
    async going(go) {
      at = undefined;
      try {
        return await go();
      } finally {
        at = url();
      }
    },
    now: () => at ?? url(),
  };
}

const DIALOG_TYPES: readonly DialogType[] = ['alert', 'confirm', 'prompt', 'beforeunload'];

/** A type nobody knows is a question, so it gets a question's answer. */
export const asDialogType = (raw: string | undefined): DialogType =>
  DIALOG_TYPES.find((type) => type === raw) ?? 'confirm';
