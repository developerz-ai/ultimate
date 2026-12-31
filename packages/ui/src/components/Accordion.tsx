// Expandable sections built on `<details>`/`<summary>`: open/close, keyboard, focus and
// `aria-expanded` are the browser's, so the component works with JavaScript disabled and
// there is no open-state to hydrate. `exclusive` is the native `name` group, not a listener.

import type { JSX } from '@solidjs/web';
import { useId } from '../a11y';
import { cx } from '../cx';
import { iconChevronDown } from '../icons/glyphs/chevron-down';
import { registeredSolidRuntime } from '../theme/runtime-slot';
import type { Accessor } from '../theme/solid-adapter';
import styles from './Accordion.module.scss';
import type { AccordionSection } from './accordion-view';
import { accordionOpenIds } from './accordion-view';
import type { HeadingLevel } from './heading-level';
import { headingTag } from './heading-level';
import { headingNode } from './heading-node';
import { Icon } from './Icon';
import { rowsOf } from './kept-rows';
import { thunk } from './thunk';

export interface AccordionItem extends AccordionSection {
  /** Already-translated section title. */
  title: string;
  panel: JSX.Element;
  /** Expanded on first paint — a real `open` attribute, so no script has to run. */
  defaultOpen?: boolean | undefined;
}

export interface AccordionProps {
  items: readonly AccordionItem[];
  /** One section open at a time, through the native `<details name>` group. */
  exclusive?: boolean | undefined;
  /**
   * Wraps each title in a heading of this level, putting the sections in the page outline. Left
   * out, a title is plain text inside the disclosure button — which is what a screen reader
   * announces either way.
   */
  level?: HeadingLevel | undefined;
  /** Fires on every open and close, once the browser has already applied it. */
  onToggle?: ((id: string, open: boolean) => void) | undefined;
  class?: string | undefined;
}

export function Accordion(props: AccordionProps): JSX.Element {
  const base = useId('accordion');
  const rt = registeredSolidRuntime();
  // Read once per change: an inline list builds every panel again each time it is asked for.
  const items = rt === null ? () => props.items : rt.createMemo(() => props.items);
  const open = accordionOpenIds(items(), props.exclusive === true);
  // Resolved once, so an off-scale level throws `X_UI_INVALID_VALUE` here as it always did.
  const heading = props.level === undefined ? undefined : headingTag(props.level);

  // A section keeps its node while it is listed: drawn again by a live title it shut on its reader,
  // and `open` is what the FIRST paint says, the browser's and the reader's from then on.
  const section = (item: Accessor<AccordionItem>, id: string): JSX.Element => (
    <details
      id={`${base}-${id}`}
      class={styles['section']}
      name={props.exclusive === true ? base : undefined}
      open={open.has(id)}
      onToggle={(event) => props.onToggle?.(id, event.currentTarget.open)}
    >
      <summary class={styles['summary']}>
        <Icon glyph={iconChevronDown} class={styles['marker']} size="sm" />
        {heading === undefined ? (
          <span class={styles['title']}>{item().title}</span>
        ) : (
          headingNode(heading, { class: styles['title'] }, () => item().title)
        )}
      </summary>
      <div class={styles['panel']}>{item().panel}</div>
    </details>
  );
  const sections = rowsOf(rt, (item: AccordionItem) => item.id, section);

  return <div class={cx(styles['accordion'], props.class)}>{thunk(() => sections(items()))}</div>;
}
