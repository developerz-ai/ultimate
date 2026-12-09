// The one reorder state machine `SortableList` and `Board` share: a lifted item and where it sits,
// the preview it makes of the caller's groups, keyboard and pointer input, and the drop as a
// REQUEST — the preview holds until `onMove` settles, and a refusal puts it back and says so.

import type { Direction } from '@ultimat3/core';
import type { SolidRuntime } from '../theme/solid-adapter';
import type { DragHandlers, DragPoint } from './pointer-drag';
import {
  type AxisBox,
  type AxisSpan,
  type CanDrop,
  dropMove,
  moveBetween,
  pointerGroup,
  pointerIndex,
  type SortGroup,
  type SortMove,
  type SortPosition,
  sortKeyStep,
  sortPositions,
  sortSpeech,
} from './sort-view';

/** The four things said aloud, each taking `{ position, total, group }`. */
export type SortSpeech = 'lift' | 'moved' | 'dropped' | 'cancelled';

export interface SortControllerInput<T> {
  readonly groups: () => readonly SortGroup<T>[];
  readonly itemKey: (item: T) => string;
  readonly onMove: (move: SortMove) => unknown;
  readonly canDrop?: CanDrop<T> | undefined;
  readonly dir: () => Direction;
  /** Text for one announcement; the component reads its catalog, a test reads a literal. */
  readonly say: (what: SortSpeech, params: ReturnType<typeof sortSpeech>) => void;
  readonly groupLabel: (id: string) => string;
}

/** Geometry the pointer path reads: the groups along the inline axis, items along the block. */
export interface SortMeasure {
  groupBoxes(): readonly AxisBox[];
  itemSpans(group: number, without: string): readonly AxisSpan[];
}

export type SortRuntime = Pick<SolidRuntime, 'createSignal'>;

interface Held {
  readonly id: string;
  readonly at: SortPosition;
}

export interface SortController<T> {
  /** The caller's groups, with a lifted or in-flight item shown where it is headed. */
  view(): readonly SortGroup<T>[];
  lifted(): string | null;
  /** True for a key the handle consumed — the component then prevents its default. */
  key(id: string, event: { key: string; altKey: boolean }): boolean;
  pointer(id: string, measure: SortMeasure): DragHandlers;
  /** Tab left the lifted handle: put it back. */
  leave(id: string): void;
}

export function sortController<T>(
  rt: SortRuntime,
  input: SortControllerInput<T>,
): SortController<T> {
  const [lift, setLift] = rt.createSignal<Held | null>(null);
  const [held, setHeld] = rt.createSignal<Held | null>(null);

  const origin = (id: string): SortPosition | undefined =>
    sortPositions(input.groups(), input.itemKey).get(id);
  const accepts =
    (id: string) =>
    (group: string): boolean => {
      const at = origin(id);
      const item = at === undefined ? undefined : input.groups()[at.group]?.items[at.index];
      if (item === undefined || input.canDrop === undefined) return true;
      return input.groups()[at?.group ?? -1]?.id === group || input.canDrop(item, group);
    };
  // A lift whose item left the groups (a live update deleted the card) is no lift: its node is
  // gone, so the `focusout` that would release it never comes, and every other handle's keys
  // were refused against it until a reload. Forgotten when seen gone — the surface reads this on
  // every change of the groups — or the card coming back would be lifted again, by nobody.
  const lifting = (): Held | null => {
    const current = lift();
    if (current === null || origin(current.id) !== undefined) return current;
    setLift(null);
    return null;
  };
  /** The groups with `moving` shown where it is headed — what the screen shows once it lands. */
  const viewWith = (moving: Held | null): readonly SortGroup<T>[] => {
    const groups = input.groups();
    const from = moving === null ? undefined : origin(moving.id);
    return moving === null || from === undefined ? groups : moveBetween(groups, from, moving.at);
  };
  const view = (): readonly SortGroup<T>[] => viewWith(lifting() ?? held());
  /**
   * Speech is about the view a step LEADS to, named by the caller: Solid 2 lands a write at the
   * next flush, so a `view()` read in the same handler would still describe the step before.
   */
  const say = (what: SortSpeech, at: SortPosition, moving: Held | null): void =>
    input.say(what, sortSpeech(viewWith(moving), at, input.groupLabel));

  const start = (id: string): void => {
    const at = origin(id);
    if (at === undefined) return;
    setLift({ id, at });
    say('lift', at, { id, at });
  };
  const moveTo = (id: string, at: SortPosition, speak: boolean): void => {
    setLift({ id, at });
    if (speak) say('moved', at, { id, at });
  };
  const cancel = (): void => {
    const was = lift();
    setLift(null);
    const at = was === null ? undefined : origin(was.id);
    if (at !== undefined) say('cancelled', at, held());
  };
  // Only the answer to the move now held clears it: an earlier request settling while a later one
  // is in flight would otherwise snap the preview back to the stale order.
  const release = (was: Held): void => {
    if (held() === was) setHeld(null);
  };
  /** Drops `was` — the lift as it stands, or a direct step that was never shown as one. */
  const drop = (was: Held | null): void => {
    if (was === null) return;
    const from = origin(was.id);
    const item = from === undefined ? undefined : input.groups()[from.group]?.items[from.index];
    const move =
      from === undefined || item === undefined
        ? null
        : dropMove(input.groups(), item, was.id, from, was.at, input.canDrop);
    if (move === null || from === undefined) {
      setLift(null);
      if (from !== undefined) say('cancelled', from, held());
      return;
    }
    // Held, not committed: the preview stays until the caller's answer, so a row does not jump
    // back and forward again while its server echo is in flight.
    setHeld(was);
    setLift(null);
    say('dropped', was.at, was);
    Promise.resolve()
      .then(() => input.onMove(move))
      .then(
        () => release(was),
        () => {
          release(was);
          const back = origin(was.id);
          if (back !== undefined) say('cancelled', back, held() === was ? null : held());
        },
      );
  };

  return {
    view,
    lifted: () => lifting()?.id ?? null,
    key(id, event) {
      const current = lifting();
      if (current === null) {
        if (event.key === ' ' || event.key === 'Enter') {
          start(id);
          return true;
        }
        if (!event.altKey) return false;
        // A step from a move still in flight starts where the preview shows it, not at the echo.
        const pending = held();
        const at = pending?.id === id ? pending.at : origin(id);
        const base = pending?.id === id ? view() : input.groups();
        const step =
          at === undefined ? null : sortKeyStep(base, at, event.key, input.dir(), accepts(id));
        if (step === null) return false;
        drop({ id, at: step });
        return true;
      }
      if (current.id !== id) return false;
      if (event.key === 'Escape') cancel();
      else if (event.key === ' ' || event.key === 'Enter') drop(current);
      else {
        const step = sortKeyStep(view(), current.at, event.key, input.dir(), accepts(id));
        if (step === null) return event.key.startsWith('Arrow');
        moveTo(id, step, true);
      }
      return true;
    },
    pointer(id, measure): DragHandlers {
      return {
        start: () => start(id),
        move: (point: DragPoint) => {
          const current = lift();
          if (current === null) return;
          const boxes = measure.groupBoxes();
          const near = boxes.length > 1 ? pointerGroup(point, boxes) : 0;
          const group = accepts(id)(view()[near]?.id ?? '') ? near : current.at.group;
          const index = pointerIndex(point.y, measure.itemSpans(group, id));
          if (group !== current.at.group || index !== current.at.index) {
            moveTo(id, { group, index }, false);
          }
        },
        drop: () => drop(lift()),
        cancel: () => cancel(),
      };
    },
    leave(id) {
      if (lift()?.id === id) cancel();
    },
  };
}
