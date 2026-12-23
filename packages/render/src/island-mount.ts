// An island's `mount` that never leaves a blank box and never forgets the visitor. The server's
// markup is cleared for the live render and put BACK when that render throws; what the visitor did
// to it first — text, a pick, a tick, focus and caret, an open popover, a scroll — goes into the
// live copy. Framework-neutral: the caller hands in the draw (Solid's `render`).

/**
 * On a field that heard a TRUSTED `input` or `change` since its document loaded, set by the boot
 * runtime (`hydrate.ts`): the one proof a person entered what it holds. On Back or a reload the
 * browser puts an old value into the server's fresh field and says nothing, and an island told of it
 * saved it over whatever had been stored since.
 */
export const ISLAND_EDITED_PROPERTY = '__e';

/** What an island draws into its wrapper, answering the disposer (Solid's `render` does). */
export type IslandDraw = (root: HTMLElement) => () => void;

/** The parts of any element this file reads: a field's are `undefined` on everything else. */
interface Control extends HTMLElement {
  type: string;
  name?: string;
  value: string;
  defaultValue: string;
  checked: boolean;
  defaultChecked: boolean;
  open?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
  options?: ArrayLike<HTMLOptionElement>;
  selectionStart?: number | null;
  selectionEnd?: number | null;
  popoverTargetElement?: Element | null;
  [ISLAND_EDITED_PROPERTY]?: number;
  setSelectionRange(start: number, end: number): void;
}
type Step = () => void;

const TOGGLE = /^(checkbox|radio)$/;
/** Never carried: a secret, a value no visitor typed, a file no script may set. */
const PRIVATE = /^(password|hidden|file)$/;

const all = (root: Element): Control[] => Array.from(root.querySelectorAll<Control>('*'));

/** What two copies of one control share. An `id` is not in it: an island mints its own. */
const keyOf = (node: Control): string =>
  [node.tagName, node.type, node.name, node.popover, TOGGLE.test(node.type) && node.value].join();

/** The text of the wrapper's child holding `node`: what a copy of the same record repeats. */
const sectionOf = (root: Element, node: Node): string | null => {
  let at = node;
  while (at.parentNode && at.parentNode !== root) at = at.parentNode;
  return at.textContent;
};

/**
 * Finds `node`'s copy in what the island drew, or nothing — never a different field. By `id`; by a
 * `name` only it has; else by its place among its equals, when there are as many of them and the
 * section around it reads the same. A list whose rows moved reads differently, so it is left alone.
 */
function copyOf(root: Element, node: Control): () => Control | undefined {
  const key = keyOf(node);
  const equals = (): Control[] => all(root).filter((other) => keyOf(other) === key);
  const before = equals();
  const place = before.indexOf(node);
  const section = sectionOf(root, node);
  return () => {
    const now = equals();
    const copy = now.length === before.length ? now[place] : undefined;
    return (
      now.find((other) => node.id && other.id === node.id) ??
      (copy && ((node.name && !now[1]) || sectionOf(root, copy) === section) ? copy : undefined)
    );
  };
}

/** A select's picks, or the one text. */
const valuesOf = (field: Control): string[] =>
  field.options
    ? Array.from(field.options).flatMap((option) => (option.selected ? option.value : []))
    : [field.value];

const reads = (field: Control, values: readonly string[]): boolean =>
  valuesOf(field).join('\n') === values.join('\n');

/**
 * Whether it holds anything but the server's default. A copy put back to its default is the
 * comparison, never `defaultValue` itself: a range with no value reads `50` against a default of ''.
 */
function edited(field: Control): boolean {
  if (field.value === field.defaultValue) return false;
  const fresh = field.cloneNode(true) as Control;
  if (!field.options) fresh.value = fresh.defaultValue;
  return !reads(field, valuesOf(fresh));
}

/**
 * Reads what the visitor did under `root`, before it is cleared, and answers the step that puts it
 * into the live copy.
 *
 * The island learns of a value the way it would have: `input`, then `change` once the edit is over
 * — at once for a pick or a field already left, on leaving for one still focused. Never `submit`,
 * never a key. A tick is a `click()`, which is what the boot runtime replays.
 *
 * Two passes. Text, focus and caret go in with the draw, so no keystroke lands on `<body>`. What a
 * click toggles waits for the next frame: the runtime replays the very click that did it, after the
 * mount, and a tick already put back would be taken off again. Only what still differs is settled.
 */
function visitorState(root: HTMLElement): Step {
  const now: Step[] = [];
  const told: Step[] = [];
  const settle: Step[] = [];
  const active = (): Element | null | undefined => root.ownerDocument?.activeElement;
  const held = active() ?? null;

  // In document order, so a popover or a details opens before what is inside it is touched.
  for (const node of all(root)) {
    const { type, checked, scrollTop: top, scrollLeft: left } = node;
    /** Reads where `node` sits now, while it is still in the page; `act` gets its live copy later. */
    const carry = (steps: Step[], act: (live: Control) => void): void => {
      const copy = copyOf(root, node);
      steps.push(() => {
        const live = copy();
        if (live) act(live);
      });
    };

    // Only a visitor opens a popover: no attribute does.
    if (node.popover && node.matches(':popover-open')) {
      const button = (live: Control): Control | undefined =>
        all(root).find((other) => other.popoverTargetElement === live);
      // At once: closing a popover hands focus back to whatever held it when it opened, and the
      // replayed click opens this one before the settle runs.
      carry(now, (live) => button(live)?.focus());
      carry(settle, (live) => {
        if (!live.matches(':popover-open')) live.showPopover({ source: button(live) } as never);
      });
    }
    // One they are IN is never shut around them. No default says who opened any other one.
    if (node.tagName === 'DETAILS' && node.open && node.contains(held)) {
      carry(settle, (live) => {
        live.open = true;
      });
    }
    if (top || left) carry(settle, (live) => live.scrollTo({ top, left, behavior: 'instant' }));

    // Nobody was heard to enter it: what the island draws stands, however the field differs. Text
    // typed before the runtime itself had run goes with it, and that is the cheaper mistake.
    const heard = node[ISLAND_EDITED_PROPERTY] !== undefined;
    if (heard && TOGGLE.test(type)) {
      // A radio that lost its tick says nothing: the one that took it does.
      if (checked !== node.defaultChecked && (checked || type !== 'radio')) {
        carry(settle, (live) => {
          if (live.checked !== checked) live.click();
        });
      }
    } else if (
      heard &&
      /^(INPUT|TEXTAREA|SELECT)$/.test(node.tagName) &&
      !PRIVATE.test(type) &&
      edited(node)
    ) {
      const values = valuesOf(node);
      carry(now, (live) => {
        const options = Array.from(live.options ?? []);
        if (live.disabled || live.readOnly || reads(live, values)) return;
        if (!live.options) live.value = values[0] ?? '';
        // A pick the island no longer offers is not a pick: its own stands.
        else if (values.every((value) => options.some((option) => option.value === value))) {
          for (const option of options) option.selected = values.includes(option.value);
        } else return;
        const tell = (name: string): void => {
          live.dispatchEvent(new Event(name, { bubbles: true }));
        };
        const over = (): void => {
          if (reads(live, values)) tell('change');
        };
        told.push(() => {
          tell('input');
          if (live === active() && !live.options) {
            live.addEventListener('blur', over, { once: true });
          } else over();
        });
      });
    }

    if (node === held) {
      const { selectionStart: start, selectionEnd: end } = node;
      carry(now, (live) => {
        const focus = (): void => {
          live.focus({ preventScroll: true });
          if (typeof start === 'number') live.setSelectionRange(start, end as number);
        };
        focus();
        // Not focusable yet: it is inside a popover or a details the settle opens.
        if (live !== active()) settle.push(focus);
      });
    }
  }

  return () => {
    // `told` fills while `now` runs: every value is in, and focus is back, before anything is heard.
    for (const steps of [now, told]) for (const step of steps) step();
    // Before the next paint, and after the replay.
    if (settle.length > 0) {
      requestAnimationFrame(() => {
        for (const step of settle) step();
      });
    }
  };
}

/**
 * Clear `el`, draw into it, and answer the draw's disposer. A draw that THROWS restores the server
 * markup it replaced — every node, in order, including whatever the draw half-inserted before it
 * failed being taken out — and rethrows the same error, once.
 *
 * Rethrown, never swallowed: the hydration runtime's `boot` (`hydrate.ts`) is what marks the root
 * `data-x-failed`, and `/x-client-errors.js` reports an island by that marker, once per element. A
 * swallowed throw would mark the island MOUNTED and reach no error tracker — a dead control that
 * looks alive. Reporting here as well would be the second report of one failure.
 *
 * The clear is still load-bearing on success: Solid's `render` APPENDS to a container with
 * children, so without it the server's copy stays on screen above the live one.
 *
 *   export function mount(el: HTMLElement, props: Props): () => void {
 *     return mountOver(el, (root) => render(() => <Counter {...props} />, root));
 *   }
 */
export function mountOver(el: HTMLElement, draw: IslandDraw): () => void {
  const server = Array.from(el.childNodes);
  // An empty wrapper holds nothing a visitor could have touched, so it is asked for nothing more: a
  // test that mounts over a stand-in of `childNodes` and `textContent` alone did pass before this.
  const restore = server.length > 0 ? visitorState(el) : () => {};
  el.textContent = '';
  let dispose: () => void;
  try {
    dispose = draw(el);
  } catch (error) {
    // Clear-then-append, not `replaceChildren`: the same two calls the success path relies on, so
    // no host that can run the island lacks the repair (`@ultimat3/testing`'s micro-DOM did).
    el.textContent = '';
    for (const node of server) el.appendChild(node);
    // The same nodes keep their values; focus, a scroll and an open popover did not survive the clear.
    restore();
    throw error;
  }
  // Outside the `try`: an island that drew is mounted, whatever its own handlers do with an event.
  restore();
  return dispose;
}
