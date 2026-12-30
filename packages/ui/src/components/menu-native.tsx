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
import type { Accessor } from '../theme/solid-adapter';
import { solid } from '../theme/solid-adapter';
import { keptRows } from './kept-rows';
import type { MenuEntry, MenuNativeProps } from './Menu';
import styles from './Menu.module.scss';
import { menuKeys } from './menu-keys';
import popoverStyles from './NativePopover.module.scss';
import { thunk } from './thunk';

/** Where an entry goes, or `null`: disabled, or a scheme a browser would execute. */
const targetOf = (entry: MenuEntry): string | null => {
  if (entry.disabled === true) return null;
  return 'href' in entry ? safeUrl(entry.href, 'href') : safeUrl(entry.action, 'action');
};

/** An entry as it is drawn: where it goes, and whether it is the first that goes anywhere. */
interface DrawnEntry {
  readonly entry: MenuEntry;
  readonly target: string | null;
  readonly first: boolean;
}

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
  const drawn = (): readonly DrawnEntry[] => {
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
  const content = (row: Accessor<DrawnEntry>): JSX.Element => [
    thunk(() => {
      const { icon } = row().entry;
      return icon === undefined ? null : (
        <span aria-hidden="true" class={styles['icon']}>
          {icon}
        </span>
      );
    }),
    thunk(() => row().entry.label),
  ];

  const disabled = (row: Accessor<DrawnEntry>): JSX.Element => (
    <button
      type="button"
      role={role()}
      tabindex={tabStop(row().first)}
      class={classOf(row().entry)}
      disabled
    >
      {content(row)}
    </button>
  );
  // `autofocus`: opening a popover moves focus to it, so the keyboard lands on this entry.
  const link = (row: Accessor<DrawnEntry>): JSX.Element => (
    <a
      href={row().target ?? undefined}
      role={role()}
      tabindex={tabStop(row().first)}
      autofocus={row().first}
      class={classOf(row().entry)}
    >
      {content(row)}
    </a>
  );
  const post = (row: Accessor<DrawnEntry>): JSX.Element => {
    const fields = (): Readonly<Record<string, string>> => {
      const { entry } = row();
      return 'action' in entry ? (entry.fields ?? {}) : {};
    };
    return (
      <form method="post" action={row().target ?? undefined} role={mounted() ? 'none' : undefined}>
        {Object.entries(fields()).map(([name, value]) => (
          <input type="hidden" name={name} value={value} />
        ))}
        <button
          type="submit"
          role={role()}
          tabindex={tabStop(row().first)}
          autofocus={row().first}
          class={classOf(row().entry)}
        >
          {content(row)}
        </button>
      </form>
    );
  };
  // An entry keeps its node while it is listed and is the same kind of thing: a list that came again
  // under an open menu drew every entry anew, and the focus was in one of them.
  const entries = keptRows(
    rt,
    ({ entry }: DrawnEntry) => entry.id,
    (row: Accessor<DrawnEntry>) => {
      const kind = rt.createMemo(() => {
        const { entry, target } = row();
        if (target === null) return 'off';
        return 'href' in entry ? 'link' : 'post';
      });
      const draw = { off: disabled, link, post } as const;
      const node = rt.createMemo(() => {
        const drawAs = draw[kind()];
        return rt.untrack(() => drawAs(row));
      });
      return thunk(node);
    },
  );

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
        {thunk(() => entries(drawn()))}
      </div>
    </div>
  );
}
