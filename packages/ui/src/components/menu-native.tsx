// `Menu` with no `open`: links and form posts in a platform `popover`, so the browser opens it,
// closes it on Escape and a press outside, and hands focus back — with no script at all. Mounted
// in an island the SAME elements gain the menu roles, one Tab stop, arrows and typeahead.
//
// The roles arrive with the keyboard, never before it: `role="menu"` tells a screen reader to pass
// the arrows to the page, and with no script nothing there answers them.

import type { JSX } from '@solidjs/web';
import { safeUrl } from '@ultimat3/core/page';
import { useId } from '../a11y';
import { cx } from '../cx';
import { MENU_ITEM_SELECTOR, tabStopIndex } from '../roving';
import { useUi } from '../theme/context';
import { solid } from '../theme/solid-adapter';
import type { MenuEntry, MenuNativeProps } from './Menu';
import styles from './Menu.module.scss';
import { menuKeys } from './menu-keys';
import popoverStyles from './NativePopover.module.scss';

/** Where an entry goes, or `null`: disabled, or a scheme a browser would execute. */
const targetOf = (entry: MenuEntry): string | null => {
  if (entry.disabled === true) return null;
  return 'href' in entry ? safeUrl(entry.href, 'href') : safeUrl(entry.action, 'action');
};

export function nativeMenu(props: MenuNativeProps): JSX.Element {
  const ui = useUi();
  const rt = solid();
  const menuId = useId('menu');
  const [mounted, setMounted] = rt.createSignal(false, { ownedWrite: true });
  let panel: HTMLDivElement | undefined;

  rt.createEffect(
    () => undefined,
    () => {
      setMounted(true);
    },
  );

  // `?.()`: an engine with no popovers shows the panel in flow, where there is nothing to close.
  const close = (): void => panel?.hidePopover?.();
  const onKeyDown = menuKeys({ list: () => panel, dir: ui.dir, close });
  // A link into this page, or a post the client router answers, leaves the document standing.
  const onClick = (event: MouseEvent): void => {
    if ((event.target as Element | null)?.closest(MENU_ITEM_SELECTOR) != null) close();
  };

  /** Where each entry goes, and the first that goes anywhere: judged once a draw, not per entry. */
  const drawn = () => {
    const targets = props.items.map(targetOf);
    const stop = tabStopIndex(targets.map((target) => ({ disabled: target === null })));
    return props.items.map((entry, index) => ({
      entry,
      target: targets[index] ?? null,
      first: index === stop,
    }));
  };
  const role = (): 'menuitem' | undefined => (mounted() ? 'menuitem' : undefined);
  /** Unmounted, every entry is a Tab stop: there are no arrows to reach the second one with. */
  const tabStop = (first: boolean): 0 | -1 | undefined => {
    if (!mounted()) return undefined;
    return first ? 0 : -1;
  };
  const classOf = (entry: MenuEntry): string =>
    cx(styles['item'], entry.destructive === true && styles['destructive']);
  const content = (entry: MenuEntry): JSX.Element => [
    entry.icon === undefined ? null : (
      <span aria-hidden="true" class={styles['icon']}>
        {entry.icon}
      </span>
    ),
    entry.label,
  ];

  return (
    <div class={cx(styles['anchor'], props.class)}>
      {props.trigger({
        id: `${menuId}-trigger`,
        popovertarget: menuId,
        get 'aria-haspopup'() {
          return mounted() ? ('menu' as const) : undefined;
        },
      })}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: the role is `group` or `menu`, never none; the linter cannot read a role that is an expression */}
      {/* biome-ignore lint/a11y/useAriaPropsSupportedByRole: both of those roles take a name */}
      <div
        ref={(el: HTMLDivElement) => {
          panel = el;
        }}
        id={menuId}
        popover="auto"
        role={mounted() ? 'menu' : 'group'}
        aria-label={props.label}
        class={cx(
          popoverStyles['panel'],
          popoverStyles[`align-${props.align ?? 'start'}`],
          styles['panel'],
        )}
        onKeyDown={onKeyDown}
        onClick={onClick}
      >
        {drawn().map(({ entry, target, first }) => {
          if (target === null) {
            return (
              <button
                type="button"
                role={role()}
                tabindex={tabStop(first)}
                class={classOf(entry)}
                disabled
              >
                {content(entry)}
              </button>
            );
          }
          // `autofocus`: opening a popover moves focus to it, so the keyboard lands on this entry.
          if ('href' in entry) {
            return (
              <a
                href={target}
                role={role()}
                tabindex={tabStop(first)}
                autofocus={first}
                class={classOf(entry)}
              >
                {content(entry)}
              </a>
            );
          }
          return (
            <form method="post" action={target} role={mounted() ? 'none' : undefined}>
              {Object.entries(entry.fields ?? {}).map(([name, value]) => (
                <input type="hidden" name={name} value={value} />
              ))}
              <button
                type="submit"
                role={role()}
                tabindex={tabStop(first)}
                autofocus={first}
                class={classOf(entry)}
              >
                {content(entry)}
              </button>
            </form>
          );
        })}
      </div>
    </div>
  );
}
