// `page.query()` for a page nobody rendered: CSS selectors over an HTML text — no jsdom, no
// dependency at all. It answers what `snapshotExpression` answers in a browser for the same page;
// `real-chrome.e2e.test.ts` puts both to one table of pages.
//
// The selector subset is `HTMLRewriter`'s: type, `#id`, `.class`, `[attr]`, `[attr=value]`,
// `:nth-child()`, `:not()`, descendant and child. A selector it refuses is refused loudly.

import type { HtmlDocument, HtmlEntry } from './html-document';
import { htmlDocument } from './html-document';
import { markupEnabled, markupVisible } from './html-visible';
import type { ElementSnapshot } from './target';

const optionValue = ({ node, text }: HtmlEntry): string => node.attrs['value'] ?? text;

/** `select.value`: the chosen option's, else the one a menu of a single line shows. */
const selectValue = (document: HtmlDocument, { node, index, end }: HtmlEntry): string => {
  const options = document.entries.slice(index, end).filter((entry) => entry.node.tag === 'option');
  const chosen = options.filter((option) => option.node.attrs['selected'] !== undefined);
  const many = node.attrs['multiple'] !== undefined;
  const menu = !many && !(Number(node.attrs['size'] ?? '1') > 1);
  const shown = menu ? options.find((option) => markupEnabled(option.node)) : undefined;
  const picked = (many ? chosen[0] : chosen.at(-1)) ?? shown;
  return picked === undefined ? '' : optionValue(picked);
};

/**
 * `element.value`, for the elements that hold a string in it. As the page wrote it: a browser also
 * tidies what is written into a number, a date, a colour or a range.
 */
const heldValue = (document: HtmlDocument, entry: HtmlEntry): string => {
  const { tag, attrs } = entry.node;
  if (tag === 'textarea' || tag === 'output') return entry.raw;
  if (tag === 'option') return optionValue(entry);
  if (tag === 'select') return selectValue(document, entry);
  const type = tag === 'input' ? attrs['type']?.toLowerCase() : undefined;
  if (type === 'checkbox' || type === 'radio') return attrs['value'] ?? 'on';
  return ['input', 'button', 'data', 'param'].includes(tag) ? (attrs['value'] ?? '') : '';
};

export const snapshotOf = (document: HtmlDocument, entry: HtmlEntry): ElementSnapshot => ({
  tag: entry.node.tag,
  // With no prototype, as the browser driver's is (`browser-record.ts`).
  attrs: entry.node.attrs,
  text: entry.text,
  value: heldValue(document, entry),
  visible: markupVisible(entry.node),
  enabled: markupEnabled(entry.node),
  // No box and no hit-target: THERE IS NO LAYOUT ENGINE. Fabricating either is how an offline
  // suite reports a covered button as clickable. See `actionability.ts`.
});

/** Every element of the page `selector` matches, in document order. */
export async function queryHtml(
  html: string,
  selector: string,
): Promise<readonly ElementSnapshot[]> {
  const document = htmlDocument(html);
  return (await document.select(selector)).map((entry) => snapshotOf(document, entry));
}
