// One offline browsing context: recorded markup, and what the run typed into it since.

import { queryHtml } from './html-query';
import type { ElementSnapshot } from './target';

/** Typed text is an overlay keyed by `id`, then `name`, then the selector used to type it. */
const keyOf = (selector: string, element: ElementSnapshot | undefined): string => {
  if (element === undefined) return selector;
  const id = element.attrs['id'];
  if (id !== undefined) return `#${id}`;
  const name = element.attrs['name'];
  if (name !== undefined) return `[name=${name}]`;
  return selector;
};

/**
 * ONE browsing context: the page's document, or a frame's. A browser gives every context its own
 * DOM and its own form state, so this target gives every one its own markup and its own overlay.
 *
 * It is the whole fix for the frame half. The frame target used to be `{ ...base }` with `query`
 * overridden, so `type`, `clear` and `select` read the element out of the PARENT's markup and
 * wrote into the PARENT's overlay — a value typed into an iframe'd login form then read back out
 * of `page.values()`, and a `fill` seeded itself from the parent field's value.
 */
export interface OfflineDocument {
  /** The markup. Throws once the target it belongs to is closed. */
  html(): string;
  readonly overlay: Map<string, string>;
}

/** Every match, carrying whatever was typed into it. */
export async function queryDocument(
  document: OfflineDocument,
  selector: string,
): Promise<readonly ElementSnapshot[]> {
  const elements = await queryHtml(document.html(), selector);
  return elements.map((element) => {
    const typed = document.overlay.get(keyOf(selector, element));
    return typed === undefined ? element : { ...element, value: typed };
  });
}

/** Appends, exactly as typing does — the port's contract. `fill` is a `setValue('')` and then this. */
export async function typeInto(
  document: OfflineDocument,
  selector: string,
  text: string,
): Promise<void> {
  const element = (await queryDocument(document, selector))[0];
  const key = keyOf(selector, element);
  document.overlay.set(key, `${document.overlay.get(key) ?? element?.value ?? ''}${text}`);
}

export async function setValue(
  document: OfflineDocument,
  selector: string,
  value: string,
): Promise<void> {
  const element = (await queryDocument(document, selector))[0];
  document.overlay.set(keyOf(selector, element), value);
}
