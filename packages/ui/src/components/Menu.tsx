// Action menu: a trigger plus a `role="menu"` list with roving tabindex.
// Distinct from Select — a menu runs commands, it does not hold a form value.

import type { JSX } from '@solidjs/web';
import { focusTrap, rovingTabindex, useId } from '../a11y';
import { cx } from '../cx';
import { MENU_ITEM_SELECTOR, tabStopIndex } from '../roving';
import { useUi } from '../theme/context';
import { solid } from '../theme/solid-adapter';
import styles from './Menu.module.scss';

export interface MenuItem {
  id: string;
  /** Already-translated item label. */
  label: string;
  onSelect: () => void;
  disabled?: boolean | undefined;
  /** Renders with the danger role; use for irreversible actions. */
  destructive?: boolean | undefined;
  icon?: JSX.Element | undefined;
}

export interface MenuProps {
  items: readonly MenuItem[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * The menu button. `aria-controls` is present only while the list is mounted: an IDREF to an
   * element not in the document names nothing.
   */
  trigger: (control: {
    id: string;
    'aria-haspopup': 'menu';
    'aria-expanded': boolean;
    'aria-controls': string | undefined;
  }) => JSX.Element;
  /** Already-translated accessible name for the menu. */
  label: string;
  align?: 'start' | 'end' | undefined;
  class?: string | undefined;
}

export function Menu(props: MenuProps): JSX.Element {
  const ui = useUi();
  const rt = solid();
  const menuId = useId('menu');
  let root: HTMLDivElement | undefined;
  let list: HTMLDivElement | undefined;

  // Disabled items are excluded from BOTH answers — the list arrows walk and the one item that
  // carries the tab stop — because `focus()` on a disabled button silently does nothing.
  const roving = rovingTabindex(
    () =>
      list === undefined ? [] : Array.from(list.querySelectorAll<HTMLElement>(MENU_ITEM_SELECTOR)),
    { orientation: 'vertical', dir: ui.dir },
  );
  const tabStop = (): number => tabStopIndex(props.items);
  // APG menu button: Tab closes the menu and is NOT prevented — the trap hands focus back to the
  // trigger as the menu unmounts, and the browser's own Tab carries on from there.
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Tab') props.onOpenChange(false);
    else roving(event);
  };

  rt.createEffect(
    () => props.open,
    (open) => {
      if (!open || typeof document === 'undefined') return;
      const onPointerDown = (event: Event): void => {
        if (root !== undefined && !root.contains(event.target as Node)) props.onOpenChange(false);
      };
      // Cancelled, so the press is this layer's alone: an Escape nobody cancelled is also the
      // platform's close request, and a `<dialog>` holding this overlay closed on the same press.
      const onEscape = (event: KeyboardEvent): void => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        props.onOpenChange(false);
      };
      document.addEventListener('pointerdown', onPointerDown, true);
      document.addEventListener('keydown', onEscape);
      // Closing unmounts the panel with focus inside it, which resets focus to <body> and makes the
      // next Tab restart at the top of the document. The trap moves focus in on open and hands it
      // back to the trigger on close, so Escape returns the user where they were.
      const trap = list === undefined ? undefined : focusTrap(list);
      trap?.activate();
      return () => {
        document.removeEventListener('pointerdown', onPointerDown, true);
        document.removeEventListener('keydown', onEscape);
        trap?.release();
      };
    },
  );

  return (
    <div
      class={cx(styles['anchor'], props.class)}
      ref={(el: HTMLDivElement) => {
        root = el;
      }}
    >
      {/*
        Getters, so the trigger is built ONCE (`Popover`'s rule): a snapshot of `props.open` read
        here rebuilt the trigger on every open and close, and the node the trap hands focus back to
        on close was the one just thrown away — focus landed on <body>.
      */}
      {props.trigger({
        id: `${menuId}-trigger`,
        'aria-haspopup': 'menu',
        get 'aria-expanded'() {
          return props.open;
        },
        get 'aria-controls'() {
          return props.open ? menuId : undefined;
        },
      })}
      {props.open ? (
        <div
          ref={(el: HTMLDivElement) => {
            list = el;
          }}
          id={menuId}
          role="menu"
          aria-label={props.label}
          class={cx(styles['menu'], styles[`align-${props.align ?? 'start'}`])}
          onKeyDown={onKeyDown}
        >
          {props.items.map((item, index) => (
            <button
              type="button"
              role="menuitem"
              class={cx(styles['item'], item.destructive === true && styles['destructive'])}
              tabindex={index === tabStop() ? 0 : -1}
              disabled={item.disabled === true}
              onClick={() => {
                item.onSelect();
                props.onOpenChange(false);
              }}
            >
              {item.icon === undefined ? null : (
                <span aria-hidden="true" class={styles['icon']}>
                  {item.icon}
                </span>
              )}
              {item.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
