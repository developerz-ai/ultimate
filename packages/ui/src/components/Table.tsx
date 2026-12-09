// Presentational table. Owns what every hand-rolled table gets wrong: a sticky header, a first
// column that stays put while the rest scrolls, and horizontal overflow contained inside the
// table's own scroll container so the page body never scrolls sideways.

import type { JSX } from '@solidjs/web';
import { cx } from '../cx';
import styles from './Table.module.scss';

export interface TableProps {
  /** Already-translated caption. Required: a table needs an accessible name. */
  caption: string;
  children: JSX.Element;
  /** Hide the caption visually while keeping it for assistive tech. */
  hideCaption?: boolean | undefined;
  stickyHeader?: boolean | undefined;
  /** Pins the first column at the inline start while the table scrolls sideways. Off by default. */
  stickyFirstColumn?: boolean | undefined;
  /**
   * Declares `role="table"` on the element itself. For a caller that restyles the table's
   * `display` (DataTable's card view): WebKit drops a table's semantics once `display` changes,
   * and the explicit role is what keeps it a table. The rows and cells are the caller's to mark.
   */
  explicitRoles?: boolean | undefined;
  density?: 'comfortable' | 'compact' | undefined;
  /** Zebra striping. Off by default — a border is usually enough. */
  striped?: boolean | undefined;
  class?: string | undefined;
}

export function Table(props: TableProps): JSX.Element {
  return (
    // tabindex makes the scroll region keyboard-reachable, which is required whenever a scrollable
    // element has no focusable children. A tab stop with no name is a generic box announced as
    // nothing, so the box is a region named with the caption's own text. On the <section>, the
    // name is the box's alone: the <table> keeps its <caption>. `aria-label` from the same prop,
    // not `aria-labelledby`: an id costs an island `useId` (+563 B measured) for the same name.
    <section
      class={cx(styles['scroller'], props.class)}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be focusable so a keyboard can scroll it (WCAG 2.1.1, axe scrollable-region-focusable)
      tabindex="0"
      aria-label={props.caption}
    >
      <table
        role={props.explicitRoles === true ? 'table' : undefined}
        // An attribute, not a class: it is state the stylesheet and a test both read.
        data-sticky-first={props.stickyFirstColumn === true ? '' : undefined}
        class={cx(
          styles['table'],
          styles[`density-${props.density ?? 'comfortable'}`],
          props.stickyHeader !== false && styles['sticky'],
          props.striped === true && styles['striped'],
        )}
      >
        <caption class={props.hideCaption === true ? styles['srOnly'] : styles['caption']}>
          {props.caption}
        </caption>
        {props.children}
      </table>
    </section>
  );
}
