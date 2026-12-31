// Tablist with roving tabindex: one Tab in the page tab order, arrows move
// between them, Home/End jump to the ends, and arrow direction follows `dir`.
// Link mode (`hrefFor`, no `onChange`) is a `<nav>` of links with `aria-current`, never
// `role="tab"`: ARIA tabs promise panels on this page, and a link tab's panel is the next page.

import type { JSX } from '@solidjs/web';
import { ariaBool, rovingTabindex, useId } from '../a11y';
import { cx } from '../cx';
import { invalidValueError } from '../errors';
import { TAB_SELECTOR, tabStopIndex } from '../roving';
import { useUi } from '../theme/context';
import type { Accessor } from '../theme/solid-adapter';
import { solid } from '../theme/solid-adapter';
import { keptRows } from './kept-rows';
import { linkTarget } from './link-target';
import { slotOnce } from './slot-once';
import styles from './Tabs.module.scss';
import { thunk } from './thunk';

export interface TabItem {
  id: string;
  /** Already-translated tab label. */
  label: string;
  panel: JSX.Element;
  disabled?: boolean | undefined;
}

export interface TabsButtonProps {
  items: readonly TabItem[];
  /** Selected tab id. Controlled — the caller owns the state. */
  value: string;
  onChange: (id: string) => void;
  /** Already-translated accessible name for the tablist. */
  label: string;
  orientation?: 'horizontal' | 'vertical' | undefined;
  hrefFor?: undefined;
  children?: undefined;
  class?: string | undefined;
}

/** A tab that is a URL: the page the link opens renders its own content. */
export interface TabLinkItem {
  id: string;
  /** Already-translated tab label. */
  label: string;
}

export interface TabsLinkProps {
  items: readonly TabLinkItem[];
  /** The current tab's id — the page being rendered. */
  value: string;
  /** Each tab's URL. Server-rendered links: no script, and the back button works. */
  hrefFor: (id: string) => string;
  /** The `<nav>`'s accessible name. */
  label: string;
  /** The current tab's content, rendered under the links. */
  children?: JSX.Element | undefined;
  onChange?: undefined;
  orientation?: undefined;
  class?: string | undefined;
}

export type TabsProps = TabsButtonProps | TabsLinkProps;

interface Span {
  readonly left: number;
  readonly right: number;
}

/** How far a scroller moves for `item` to stand inside it. Physical, so the same under `rtl`. */
export function stripShift(box: Span, item: Span): number {
  if (item.left < box.left) return item.left - box.left;
  return item.right > box.right ? item.right - box.right : 0;
}

export function Tabs(props: TabsProps): JSX.Element {
  // A mode is fixed for a use, so the branch is decided once.
  if (props.hrefFor !== undefined) return LinkTabs(props);
  return ButtonTabs(props);
}

function LinkTabs(props: TabsLinkProps): JSX.Element {
  const panel = slotOnce(() => props.children);
  const rt = solid();
  let strip: HTMLUListElement | undefined;
  let current: HTMLAnchorElement | undefined;
  // A strip wider than a phone scrolls in its own box; the current tab is brought into it. Never
  // `scrollIntoView`: it scrolls the page as well, down to tabs the reader has not come to yet.
  rt.createEffect(
    () => undefined,
    () => {
      const box = strip?.getBoundingClientRect?.();
      const tab = current?.getBoundingClientRect?.();
      if (strip !== undefined && box !== undefined && tab !== undefined) {
        strip.scrollLeft += stripShift(box, tab);
      }
    },
  );
  const href = (id: string): string | undefined => {
    const value: unknown = props.hrefFor(id);
    if (typeof value !== 'string') throw invalidValueError('Tabs hrefFor', value, 'a string URL');
    return linkTarget(value).href;
  };
  return (
    <div class={cx(styles['tabs'], styles['orientation-horizontal'], props.class)}>
      <nav aria-label={props.label}>
        <ul
          ref={(el: HTMLUListElement) => {
            strip = el;
          }}
          class={cx(styles['list'], styles['links'])}
        >
          {props.items.map((item) => (
            <li>
              <a
                ref={(el: HTMLAnchorElement) => {
                  if (item.id === props.value) current = el;
                }}
                class={styles['tab']}
                href={href(item.id)}
                aria-current={item.id === props.value ? 'page' : undefined}
              >
                {item.label}
              </a>
            </li>
          ))}
        </ul>
      </nav>
      {panel() === undefined ? null : <div class={styles['panel']}>{panel()}</div>}
    </div>
  );
}

function ButtonTabs(props: TabsButtonProps): JSX.Element {
  const ui = useUi();
  const rt = solid();
  const base = useId('tabs');
  let list: HTMLDivElement | undefined;
  // Read once per change: an inline list builds every panel again each time it is asked for, and it
  // was asked for twice a tab, so three tabs ran each panel's effects a dozen times.
  const items = rt.createMemo(() => props.items);

  // A disabled tab is excluded from BOTH answers — the list arrows walk and the one tab that
  // carries the tab stop — because `focus()` on a disabled button silently does nothing, so a
  // disabled tab left in the list pins the reducer on its index and hides every tab after it.
  const onKeyDown = rovingTabindex(
    () => (list === undefined ? [] : Array.from(list.querySelectorAll<HTMLElement>(TAB_SELECTOR))),
    { orientation: props.orientation ?? 'horizontal', dir: ui.dir },
  );
  // The selected tab holds the tab stop; a selected tab that is disabled, or a `value` matching no
  // tab at all, falls back to the first enabled one rather than leaving the tablist unreachable.
  const tabStop = (): string | undefined => {
    const all = items();
    const selected = all.findIndex((item) => item.id === props.value);
    return all[tabStopIndex(all, selected)]?.id;
  };

  // A tab and its panel keep their nodes while they are listed: a live count in a label drew every
  // tab again, and the one the reader was on took the focus with it.
  const tabs = keptRows(
    rt,
    (item: TabItem) => item.id,
    (item: Accessor<TabItem>, id) => (
      <button
        type="button"
        role="tab"
        id={`${base}-tab-${id}`}
        class={styles['tab']}
        aria-selected={ariaBool(props.value === id)}
        aria-controls={`${base}-panel-${id}`}
        tabindex={tabStop() === id ? 0 : -1}
        disabled={item().disabled === true}
        onClick={() => props.onChange(id)}
      >
        {item().label}
      </button>
    ),
  );
  const panels = keptRows(
    rt,
    (item: TabItem) => item.id,
    (item: Accessor<TabItem>, id) => (
      <div
        role="tabpanel"
        id={`${base}-panel-${id}`}
        class={styles['panel']}
        aria-labelledby={`${base}-tab-${id}`}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the WAI-ARIA tabs pattern makes a tabpanel focusable when its content has nothing focusable
        tabindex={0}
        hidden={props.value !== id}
      >
        {item().panel}
      </div>
    ),
  );

  return (
    <div
      class={cx(
        styles['tabs'],
        styles[`orientation-${props.orientation ?? 'horizontal'}`],
        props.class,
      )}
    >
      <div
        ref={(el: HTMLDivElement) => {
          list = el;
        }}
        class={styles['list']}
        role="tablist"
        aria-label={props.label}
        aria-orientation={props.orientation ?? 'horizontal'}
        onKeyDown={onKeyDown}
      >
        {thunk(() => tabs(items()))}
      </div>
      {thunk(() => panels(items()))}
    </div>
  );
}
