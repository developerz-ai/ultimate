// What a form control holds is the browser's: the text typed, the tick, what autofill wrote. A prop
// is followed into it, written when the PROP changes. Never bound in the control's own JSX: Solid
// writes a bound `value` or `checked` again whenever an attribute beside it changes, so an error
// that set `aria-invalid` put the old value back over what had just been typed.
//
// The runtime comes from its slot, not from `solid()`: an island of one plain field never had to
// register one and must not start to throw, nor carry the 5.7 kB that throw's error costs.

import { registeredSolidRuntime } from '../theme/runtime-slot';
import type { SolidRuntime } from '../theme/solid-adapter';

/** Runs `write` for each value after `first` that differs from the one before it. */
function follower<T>(first: T, write: (next: T) => void): (next: T) => void {
  let given = first;
  return (next) => {
    if (next === given) return;
    given = next;
    write(next);
  };
}

/**
 * Follow a prop into a control. The answer is what the control is DRAWN with, for `defaultValue` or
 * `defaultChecked` — the attribute, so a form reset gives it back. `write` gets every later change
 * of `read()`, and must leave the control alone when it already holds that: writing an empty value
 * over a half-typed date clears the parts typed so far.
 */
export function followed<T>(read: () => T, write: (next: T) => void): () => T {
  const rt = registeredSolidRuntime();
  if (rt !== null) {
    const first = rt.untrack(read);
    rt.createEffect(read, follower(first, write));
    return () => first;
  }
  // No runtime, no effect: the control's own template tracks the read and runs this again.
  let drawn: { readonly first: T; readonly follow: (next: T) => void } | undefined;
  return () => {
    const next = read();
    drawn ??= { first: next, follow: follower(next, write) };
    drawn.follow(next);
    return drawn.first;
  };
}

/** The pick of a control drawn from options, which are drawn again when one of them changes. */
export interface HeldPick {
  /** What is picked now: the prop, then whatever was picked over it. */
  readonly now: () => string | undefined;
  /** What the control was drawn with: a form reset gives it back. */
  readonly first: () => string | undefined;
  readonly pick: (value: string) => void;
}

/** `control` is any of the control's elements: the one asked which form it belongs to. */
export function heldPick(
  read: () => string | undefined,
  control: () => FormControl | undefined,
): HeldPick {
  const rt = registeredSolidRuntime();
  // Without a runtime the pick is the browser's alone, and options drawn again show the prop.
  if (rt === null) return { now: read, first: read, pick: () => {} };
  const first = rt.untrack(read);
  const [now, pick] = rt.createSignal<string | undefined>(first, { ownedWrite: true });
  rt.createEffect(
    read,
    follower(first, (next) => {
      pick(next);
    }),
  );
  onFormReset(rt, control, backTo(rt, now, pick, first));
  return { now, first: () => first, pick };
}

type FormControl = Pick<HTMLInputElement, 'form'>;

/** Called as the reset is heard; the answer runs once the form HAS been reset, never if it was not. */
export type FormReset = () => () => void;

/**
 * What is bound to a control goes back to `first`. A value the page gave in the same turn stands: it is
 * given again, for the browser may have written its own first value over it.
 */
export const backTo =
  <T>(rt: SolidRuntime, now: () => T, set: (next: T) => void, first: T): FormReset =>
  () => {
    const found = rt.untrack(now);
    return () => {
      const given = rt.untrack(now);
      set(first);
      if (given !== found) setTimeout(() => set(given));
    };
  };

/**
 * The event comes BEFORE the browser puts the first values back, and any listener still to come may
 * cancel it. Whether one did, and what the control holds then, is known a task later: nothing is
 * done until then, so there is nothing to undo.
 */
export const resetListener =
  (reset: FormReset) =>
  (event: Event): void => {
    const over = reset();
    setTimeout(() => {
      if (!event.defaultPrevented) over();
    });
  };

/**
 * A form reset says nothing to its controls, so what a component drew beside one — a slider's
 * number, a calendar's day — is told here.
 */
export function onFormReset(
  rt: SolidRuntime,
  control: () => FormControl | undefined,
  reset: FormReset,
): void {
  const heard = resetListener(reset);
  rt.createEffect(
    () => undefined,
    () => {
      const form = control()?.form;
      form?.addEventListener('reset', heard);
      return () => form?.removeEventListener('reset', heard);
    },
  );
}
