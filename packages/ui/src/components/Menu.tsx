// Action menu: a trigger plus a list of what can be done, arrows, Home, End and typeahead moving
// between items. Two modes: links and form posts (`href`, `action`) with no `open` work with no
// script, in a platform popover; commands (`onSelect`) are run by an island that holds `open`.
// Distinct from Select — a menu does things, it does not hold a form value.

import type { JSX } from '@solidjs/web';
import { focusTrap, useId } from '../a11y';
import { cx } from '../cx';
import { tabStopIndex } from '../roving';
import { useUi } from '../theme/context';
import { solid } from '../theme/solid-adapter';
import styles from './Menu.module.scss';
import { menuKeys } from './menu-keys';
import { nativeMenu } from './menu-native';
import { listenOutsidePress } from './outside-press';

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

interface MenuEntryBase {
  id: string;
  /** Already-translated label. */
  label: string;
  disabled?: boolean | undefined;
  /** Renders with the danger role; use for irreversible actions. */
  destructive?: boolean | undefined;
  icon?: JSX.Element | undefined;
}

/** An entry that goes somewhere. */
export interface MenuLinkItem extends MenuEntryBase {
  /** A `javascript:` URL is refused: the entry renders disabled. */
  href: string;
}

/**
 * An entry that posts: one `<form method="post">` around its button. HTML drops a form inside a
 * form, so a menu holding one never sits inside another form.
 */
export interface MenuPostItem extends MenuEntryBase {
  /** The action's route, as `<Form action>` takes it. */
  action: string;
  /** Hidden inputs the post carries: the row's id. */
  fields?: Readonly<Record<string, string>> | undefined;
}

export type MenuEntry = MenuLinkItem | MenuPostItem;

/** Links and posts, with no script: the browser opens and closes it. */
export interface MenuNativeProps {
  /** Every entry works before an island mounts, so `onSelect` is not one: that is `open`'s mode. */
  items: readonly MenuEntry[];
  /**
   * The menu button. Spread the control on `<Button>` or `<IconButton>`: `popovertarget` is what
   * opens the menu, and the browser reports expanded from it.
   */
  trigger: (control: {
    id: string;
    popovertarget: string;
    'aria-haspopup': 'menu' | undefined;
  }) => JSX.Element;
  /** Already-translated accessible name for the menu. */
  label: string;
  align?: 'start' | 'end' | undefined;
  class?: string | undefined;
  open?: undefined;
  onOpenChange?: undefined;
}

/** Commands an island runs: it holds `open`. */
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

export type MenuModeProps = MenuNativeProps | MenuProps;

/*
 * Overloads, not the bare union: the two `trigger` controls differ, and under a union TypeScript
 * gives an inline `trigger={(control) => …}` no type at all. `MenuProps` last: `Parameters<typeof
 * Menu>` reads the last one, and that is the type it has always answered.
 */
export function Menu(native: MenuNativeProps): JSX.Element;
export function Menu(controlled: MenuProps): JSX.Element;
export function Menu(props: MenuModeProps): JSX.Element {
  // Who holds `open` is fixed for the menu's life, so deciding it once in the body is right.
  return props.onOpenChange === undefined ? nativeMenu(props) : controlledMenu(props);
}

function controlledMenu(props: MenuProps): JSX.Element {
  const ui = useUi();
  const rt = solid();
  const menuId = useId('menu');
  let root: HTMLDivElement | undefined;
  let list: HTMLDivElement | undefined;

  const tabStop = (): number => tabStopIndex(props.items);
  // APG menu button: Tab closes the menu and is NOT prevented — the trap hands focus back to the
  // trigger as the menu unmounts, and the browser's own Tab carries on from there.
  const onKeyDown = menuKeys({
    list: () => list,
    dir: ui.dir,
    close: () => props.onOpenChange(false),
  });

  rt.createEffect(
    () => props.open,
    (open) => {
      if (!open || typeof document === 'undefined') return;
      // Cancelled, so the press is this layer's alone: an Escape nobody cancelled is also the
      // platform's close request, and a `<dialog>` holding this overlay closed on the same press.
      const onEscape = (event: KeyboardEvent): void => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        props.onOpenChange(false);
      };
      const stopOutside = listenOutsidePress(
        () => root,
        () => props.onOpenChange(false),
      );
      document.addEventListener('keydown', onEscape);
      // Closing unmounts the panel with focus inside it, which resets focus to <body> and makes the
      // next Tab restart at the top of the document. The trap moves focus in on open and hands it
      // back to the trigger on close, so Escape returns the user where they were.
      const trap = list === undefined ? undefined : focusTrap(list);
      trap?.activate();
      return () => {
        stopOutside();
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
