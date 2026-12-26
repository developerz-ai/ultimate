// A key that changes what is drawn must not lose its reader: the day they left is in a month no
// longer shown, Previous goes on the first page, Next is disabled on the last. Focus on a node that
// left is focus on <body>, where the next key does nothing. Focus the reader took elsewhere
// themselves is never moved.

import type { SolidRuntime } from '../theme/solid-adapter';

/** Focusable now: a disabled control, by a fieldset around it too, refuses it and says nothing. */
export const firstEnabled = (within: HTMLElement): HTMLElement | null =>
  within.querySelector('a[href], button:not(:disabled)');

/**
 * `changes` is what the update reads. Its run comes before the page is touched, so who holds the
 * focus is read there; once the update is drawn and they no longer do, `next` says who takes it.
 */
export function keepFocus<E extends HTMLElement>(
  rt: SolidRuntime,
  root: () => E | undefined,
  changes: () => unknown,
  next: (root: E, lost: HTMLElement) => HTMLElement | null = firstEnabled,
): void {
  rt.createEffect(
    () => {
      changes();
      const within = root();
      const active = within?.ownerDocument?.activeElement;
      return { held: active != null && within?.contains(active) ? (active as HTMLElement) : null };
    },
    ({ held }) => {
      const within = root();
      if (held === null || within === undefined) return;
      if (held.isConnected && !held.matches(':disabled')) return;
      rt.untrack(() => next(within, held))?.focus();
    },
  );
}
