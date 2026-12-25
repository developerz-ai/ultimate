// `<Toaster>` for an island that carries no Solid. The server draws the region, empty; this keeps
// its list on the store's visible slice, with the nodes `Toast` and `Toaster` would build. A page
// whose only reason to load a UI runtime is the corner that says "Saved" does not load one.
//
// Two drawings of one toast, so they are held together: `draw-toasts.test.ts` compares the tree,
// `packages/cli/e2e/ui-draw-toasts.e2e.test.ts` the HTML a browser gets from each.

import { restOnBars } from '../toast/edge-bars';
import { type ToastItem, visibleToasts } from '../toast/toast-state';
import type { ToastStore } from '../toast/toast-store';
import buttonStyles from './Button.module.scss';
import { buttonClassKeys } from './button-classes';
import iconButtonStyles from './IconButton.module.scss';
import styles from './Toast.module.scss';
import type { Tone } from './variants';

export interface DrawToastsOptions {
  /** The queue. One per region — `toastStore()` in the island that calls this. */
  readonly store: ToastStore;
  /** Already-translated name of each toast's close button. */
  readonly dismissLabel: string;
}

// `appendChild` and `textContent`, not `append` and `replaceChildren`: an app mounts this in
// `@ultimat3/testing`'s DOM, which has the calls compiled Solid makes and no others.
function element(
  tag: string,
  attributes: Readonly<Record<string, string | undefined>>,
  content: string | readonly HTMLElement[],
): HTMLElement {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value !== undefined) el.setAttribute(name, value);
  }
  if (typeof content === 'string') el.textContent = content;
  else for (const child of content) el.appendChild(child);
  return el;
}

const classes = (...names: readonly (string | undefined)[]): string => names.join(' ');

/** A key the sheet's `tone-classes` mixin emits; every other one is a literal `style-classes.test.ts` reads. */
const toneClass = (sheet: Readonly<Record<string, string>>, tone: Tone): string | undefined =>
  sheet[`tone-${tone}`];

function toastRow({ store, dismissLabel }: DrawToastsOptions, item: ToastItem): HTMLElement {
  const { id, title, tone, message, action } = item;
  const content = element('div', { class: styles['content'] }, [
    ...(title === undefined ? [] : [element('p', { class: styles['title'] }, title)]),
    element('div', { class: styles['body'] }, message),
  ]);
  const row = element('li', { class: classes(styles['toast'], toneClass(styles, tone)) }, [
    content,
  ]);

  if (action !== undefined) {
    const take = element(
      'button',
      {
        type: 'button',
        class: classes(
          ...buttonClassKeys({ size: 'sm', variant: 'ghost', tone }).map(
            (key) => buttonStyles[key],
          ),
        ),
        'aria-disabled': 'false',
        'aria-busy': 'false',
      },
      [element('span', { class: buttonStyles['label'] }, action.label)],
    );
    // Taking the offer answers it, so the toast goes too.
    take.addEventListener('click', () => {
      action.onAction();
      store.dismiss(id);
    });
    row.appendChild(take);
  }

  const close = element(
    'button',
    {
      type: 'button',
      title: dismissLabel,
      'aria-label': dismissLabel,
      class: classes(
        iconButtonStyles['iconButton'],
        iconButtonStyles['variant-ghost'],
        toneClass(iconButtonStyles, 'neutral'),
        iconButtonStyles['size-sm'],
      ),
    },
    [
      element('span', { 'aria-hidden': 'true', class: iconButtonStyles['glyph'] }, [
        element('span', { 'aria-hidden': 'true' }, '×'),
      ]),
    ],
  );
  close.addEventListener('click', () => store.dismiss(id));
  row.appendChild(close);
  return row;
}

/**
 * Keeps `region`, the `<section>` a server-rendered `<Toaster>` left on the page, on the store.
 * A toast is in the list when `show()` returns. Answers the stop, which takes its toasts off.
 */
export function drawToasts(region: HTMLElement, options: DrawToastsOptions): () => void {
  const { store } = options;
  const list = region.querySelector('ol') as HTMLOListElement;
  // One node per toast id: a survivor is not read out again, and keeps the focus on its button.
  const rows = new Map<string, HTMLElement>();

  const draw = (): void => {
    const shown = visibleToasts(store.queue());
    const ids = new Set(shown.map((item) => item.id));
    for (const [id, row] of rows) {
      if (ids.has(id)) continue;
      row.remove();
      rows.delete(id);
    }
    // The queue keeps arrival order, so whatever surfaces belongs at the end.
    for (const item of shown) {
      if (rows.has(item.id)) continue;
      const row = toastRow(options, item);
      rows.set(item.id, row);
      list.appendChild(row);
    }
  };

  // The four that bubble up from a toast, as `ToastRegion` hears them.
  const heard = Object.entries({
    mouseover: () => store.hold('pointer'),
    mouseout: () => store.release('pointer'),
    focusin: () => store.hold('focus'),
    focusout: () => store.release('focus'),
  });
  for (const [type, handler] of heard) list.addEventListener(type, handler);

  const startEdge = styles['placement-block-start-inline-end'] ?? '';
  const stopResting = restOnBars(region, region.classList.contains(startEdge) ? 'start' : 'end');
  const unsubscribe = store.subscribe(draw);
  list.textContent = '';
  draw();

  return () => {
    unsubscribe();
    for (const [type, handler] of heard) list.removeEventListener(type, handler);
    stopResting();
    list.textContent = '';
  };
}
