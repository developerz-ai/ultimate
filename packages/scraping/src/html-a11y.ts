// `accessibility()` for the offline drivers: the HTML-AAM mapping of the markup — an explicit
// `role`, else the implicit one, and the accessible name in accname order.
//
// Name sources: `aria-labelledby`, `aria-label`, the native label, content, `title`, `placeholder`.
// No CSS and no script run here, so what a stylesheet hides or a script rewrites is not seen; the
// table below is the elements whose mapping needs neither, and every other element answers no
// role — the answer a `<div onclick>` must get, which is the defect this read finds.

import type { HtmlDocument, HtmlEntry } from './html-document';
import { htmlDocument } from './html-document';
import { words } from './html-rules';
import type { HtmlNode } from './html-tree';
import { markupAnnounced, markupEnabled } from './html-visible';
import type { AxNode } from './target';

/** Input `type` → role. Absent and unknown types are text fields, as in a browser. */
const INPUT_ROLES: Readonly<Record<string, string>> = {
  button: 'button',
  submit: 'button',
  reset: 'button',
  image: 'button',
  checkbox: 'checkbox',
  radio: 'radio',
  range: 'slider',
  number: 'spinbutton',
  search: 'searchbox',
};

/** Tag → implicit role, for the elements whose mapping depends on nothing but the tag. */
const TAG_ROLES: Readonly<Record<string, string>> = {
  button: 'button',
  textarea: 'textbox',
  option: 'option',
  h1: 'heading',
  h2: 'heading',
  h3: 'heading',
  h4: 'heading',
  h5: 'heading',
  h6: 'heading',
  ul: 'list',
  ol: 'list',
  li: 'listitem',
  nav: 'navigation',
  main: 'main',
  article: 'article',
  aside: 'complementary',
  dialog: 'dialog',
  table: 'table',
  tr: 'row',
  td: 'cell',
  th: 'columnheader',
  p: 'paragraph',
  progress: 'progressbar',
};

/** Roles whose name comes from their content when nothing names them first (accname §4.3.2 F). */
const NAMED_FROM_CONTENT = new Set([
  'button',
  'link',
  'heading',
  'option',
  'cell',
  'columnheader',
  'checkbox',
  'radio',
  'tab',
  'menuitem',
  'treeitem',
  'row',
]);

/** Elements a `disabled` attribute applies to — elsewhere it is not a state a reader is told. */
const DISABLEABLE = new Set(['button', 'input', 'select', 'textarea', 'option', 'fieldset']);

const own = (record: Readonly<Record<string, string>>, key: string): string | undefined =>
  Object.hasOwn(record, key) ? record[key] : undefined;

const nonEmpty = (value: string | undefined): string | undefined => {
  const trimmed = value?.replaceAll(/\s+/g, ' ').trim();
  return trimmed === undefined || trimmed === '' ? undefined : trimmed;
};

/** The element's role: the first token of an explicit `role`, else the implicit one, else none. */
function roleOf({ tag, attrs }: HtmlNode): string {
  const explicit = nonEmpty(attrs['role'])?.split(' ')[0]?.toLowerCase();
  if (explicit !== undefined) return explicit;
  if (tag === 'a' || tag === 'area') return attrs['href'] === undefined ? '' : 'link';
  if (tag === 'img') return attrs['alt'] === '' ? '' : 'image';
  if (tag === 'select') {
    return attrs['multiple'] !== undefined || Number(attrs['size'] ?? '0') > 1
      ? 'listbox'
      : 'combobox';
  }
  if (tag === 'input') {
    const type = (attrs['type'] ?? 'text').toLowerCase();
    if (type === 'hidden') return '';
    return own(INPUT_ROLES, type) ?? 'textbox';
  }
  return own(TAG_ROLES, tag) ?? '';
}

/** A person hears a name. A page can name one text ten thousand times, and each time it is said. */
const LONGEST_NAME = 65_536;
const joined = (entries: readonly (HtmlEntry | undefined)[]): string => {
  let name = '';
  for (const entry of entries) {
    if (name.length > LONGEST_NAME) break;
    name += ` ${entry?.text ?? ''}`;
  }
  return name;
};

/** Elements a `<label>` can name. */
const LABELABLE = words('button input meter output progress select textarea');
const labelable = ({ node: { tag, attrs } }: HtmlEntry): boolean =>
  LABELABLE.has(tag) && !(tag === 'input' && attrs['type']?.toLowerCase() === 'hidden');

interface LabelledPage {
  readonly document: HtmlDocument;
  /** Every control's labels, in document order. */
  readonly labels: ReadonlyMap<HtmlEntry, readonly HtmlEntry[]>;
}

/**
 * A `<label>` names the element its `for` does, and with no `for` the first control inside it. Read
 * in one pass, however many controls are asked about.
 */
function labelsOf(document: HtmlDocument): LabelledPage['labels'] {
  const labels = new Map<HtmlEntry, HtmlEntry[]>();
  let following: HtmlEntry | undefined;
  // From the end, so the first control after a label's start is the last one passed.
  for (const entry of document.entries.toReversed()) {
    if (labelable(entry)) following = entry;
    if (entry.node.tag !== 'label') continue;
    const id = entry.node.attrs['for'];
    const inside = following !== undefined && following.index < entry.end ? following : undefined;
    const control = id === undefined ? inside : document.byId(id);
    if (control === undefined || !labelable(control)) continue;
    const found = labels.get(control);
    if (found === undefined) labels.set(control, [entry]);
    else found.push(entry);
  }
  for (const found of labels.values()) found.reverse();
  return labels;
}

function nativeName(page: LabelledPage, entry: HtmlEntry, role: string): string | undefined {
  const { tag, attrs } = entry.node;
  const type = (attrs['type'] ?? '').toLowerCase();
  if (tag === 'img' || tag === 'area' || (tag === 'input' && type === 'image')) {
    return nonEmpty(attrs['alt']);
  }
  if (tag === 'input' && (type === 'submit' || type === 'reset' || type === 'button')) {
    const fallback = type === 'submit' ? 'Submit' : type === 'reset' ? 'Reset' : undefined;
    return nonEmpty(attrs['value']) ?? fallback;
  }
  if (tag === 'input' || tag === 'textarea' || tag === 'select') {
    const label = nonEmpty(joined(page.labels.get(entry) ?? []));
    if (label !== undefined) return label;
  }
  if (!NAMED_FROM_CONTENT.has(role)) return undefined;
  // Content includes a descendant image's `alt`: `<a href="/"><img alt="Home"></a>` is "Home".
  let content = entry.text;
  for (let at = entry.index + 1; at < entry.end; at += 1) {
    const inside = page.document.entries[at]?.node;
    if (inside?.tag === 'img') content += ` ${inside.attrs['alt'] ?? ''}`;
  }
  return nonEmpty(content);
}

/** The accessible name, in the order accname walks the sources. `''` when nothing names it. */
function nameOf(page: LabelledPage, entry: HtmlEntry, role: string): string {
  const { attrs } = entry.node;
  // Not `\s`: a no-break space is a character of an id.
  const ids = (attrs['aria-labelledby'] ?? '').split(/[\t\n\f\r ]+/);
  const labelledBy = joined(ids.map((id) => page.document.byId(id)));
  const placeholderNames = role === 'textbox' || role === 'searchbox';
  return (
    nonEmpty(labelledBy) ??
    nonEmpty(attrs['aria-label']) ??
    nativeName(page, entry, role) ??
    nonEmpty(attrs['title']) ??
    (placeholderNames ? nonEmpty(attrs['placeholder']) : undefined) ??
    ''
  );
}

/**
 * Every match's node, in document order, at most `max`. One the markup hides (`markupAnnounced`) is
 * IGNORED with nothing computed, which is the answer a browser's pruned subtree gives.
 */
export async function htmlAccessibility(
  html: string,
  selector: string,
  max: number,
): Promise<readonly AxNode[]> {
  const document = htmlDocument(html);
  const page: LabelledPage = { document, labels: labelsOf(document) };
  return (await document.select(selector)).slice(0, max).map((entry): AxNode => {
    const { node } = entry;
    if (!markupAnnounced(node)) return { role: '', name: '', ignored: true };
    const role = roleOf(node);
    const told = DISABLEABLE.has(node.tag) || node.attrs['aria-disabled'] !== undefined;
    return {
      role,
      name: nameOf(page, entry, role),
      ...(told && !markupEnabled(node) ? { disabled: true } : {}),
      ignored: false,
    };
  });
}
