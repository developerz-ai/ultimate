// `accessibility()` for the offline drivers: the HTML-AAM mapping of the markup — an explicit
// `role`, else the implicit one, and the accessible name in accname order.
//
// Name sources: `aria-labelledby`, `aria-label`, the native label, content, `title`, `placeholder`.
// No CSS and no script run here, so what a stylesheet hides or a script rewrites is not seen; the
// table below is the elements whose mapping needs neither, and every other element answers no
// role — the answer a `<div onclick>` must get, which is the defect this read finds.

import type { HtmlDocument, HtmlEntry } from './html-document';
import { htmlDocument } from './html-document';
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

/** `<label for=id>` first, then the label the control sits INSIDE: accname §4.3.2 D names both. */
function labelOf(document: HtmlDocument, { node, index }: HtmlEntry): string | undefined {
  const labels = document.entries.filter((entry) => entry.node.tag === 'label');
  const { id } = node.attrs;
  const named = labels.filter((label) => id !== undefined && label.node.attrs['for'] === id);
  const around = labels.findLast((label) => label.index < index && index < label.end);
  return nonEmpty(joined(named)) ?? nonEmpty(around?.text);
}

function nativeName(document: HtmlDocument, entry: HtmlEntry, role: string): string | undefined {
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
    const label = labelOf(document, entry);
    if (label !== undefined) return label;
  }
  if (!NAMED_FROM_CONTENT.has(role)) return undefined;
  // Content includes a descendant image's `alt`: `<a href="/"><img alt="Home"></a>` is "Home".
  const images = document.entries
    .slice(entry.index + 1, entry.end)
    .map(({ node }) => (node.tag === 'img' ? (node.attrs['alt'] ?? '') : ''));
  return nonEmpty([entry.text, ...images].join(' '));
}

/** The accessible name, in the order accname walks the sources. `''` when nothing names it. */
function nameOf(document: HtmlDocument, entry: HtmlEntry, role: string): string {
  const { attrs } = entry.node;
  const labels = nonEmpty(attrs['aria-labelledby'])?.split(' ') ?? [];
  const labelledBy = joined(labels.map((id) => document.byId(id)));
  const text = role === 'textbox' || role === 'searchbox';
  return (
    nonEmpty(labelledBy) ??
    nonEmpty(attrs['aria-label']) ??
    nativeName(document, entry, role) ??
    nonEmpty(attrs['title']) ??
    (text ? nonEmpty(attrs['placeholder']) : undefined) ??
    ''
  );
}

/**
 * Every match's node, in document order, at most `max`. One the markup hides — itself or anything
 * round it: `hidden`, `aria-hidden`, an inline `display: none` — is IGNORED with nothing computed,
 * which is the answer a browser's pruned subtree gives.
 */
export async function htmlAccessibility(
  html: string,
  selector: string,
  max: number,
): Promise<readonly AxNode[]> {
  const document = htmlDocument(html);
  return (await document.select(selector)).slice(0, max).map((entry): AxNode => {
    const { node } = entry;
    if (!markupAnnounced(node)) return { role: '', name: '', ignored: true };
    const role = roleOf(node);
    const told = DISABLEABLE.has(node.tag) || node.attrs['aria-disabled'] !== undefined;
    return {
      role,
      name: nameOf(document, entry, role),
      ...(told && !markupEnabled(node) ? { disabled: true } : {}),
      ignored: false,
    };
  });
}
