// The document a browser builds from an HTML text: the "tree construction" half of the standard,
// so an offline read sees the elements the real page has. Real pages leave `</li>`, `</td>` and
// `</p>` out, and the tree is where that stops being visible. `real-chrome.e2e.test.ts` asks a real
// Chrome about the same pages.
//
// One rule is not the standard's, on purpose: a table's part with no table round it is KEPT, and a
// browser drops it. `queryHtml()` is also handed the `<tr>`s an endpoint answers with.

import { FORMATTING, formattingList, MAX_HELD } from './html-formatting';
import {
  BUTTON_SCOPE,
  CELL,
  CLOSES_OWN,
  CLOSES_P,
  DEFINITION,
  DOCUMENT_SCOPE,
  EDGE,
  ENDS_DRAWING,
  FOSTERING,
  HEAD_TAGS,
  HEADING,
  HEADINGS,
  HTML_INSIDE,
  holderOf,
  IMPLIED,
  ITEM,
  kindsOf,
  LIST_SCOPE,
  MARKED,
  PLAIN,
  RUBY,
  SCOPE,
  SPECIAL,
  TABLE_CONTEXT,
  TABLE_PARTS,
  TABLE_SCOPE,
  TEXT_ONLY,
  VOID_TAGS,
  words,
} from './html-rules';
import type { HtmlAttributes } from './html-tokens';
import { tokenizeHtml } from './html-tokens';

export interface HtmlNode {
  readonly tag: string;
  readonly attrs: HtmlAttributes;
  /** Of an `<svg>` or a `<math>`: a self-closing tag closes, and no HTML rule applies inside it. */
  readonly foreign: 'svg' | 'math' | undefined;
  /** The groups of `html-rules.ts` it belongs to, one bit each. */
  readonly kinds: number;
  parent: HtmlNode | undefined;
  readonly children: (HtmlNode | string)[];
}

/** Chrome's own limit on how deep a document nests; it keeps every walk up the tree short. */
const MAX_DEPTH = 512;

const BLANK = /^[\t\n\f ]*$/;
/** Blocks that do not end the search for the list item before this one. */
const IN_AN_ITEM = words('address div p');

const element = (
  tag: string,
  attrs: HtmlAttributes = Object.create(null) as HtmlAttributes,
  foreign?: HtmlNode['foreign'],
): HtmlNode => {
  const kinds = foreign === undefined ? kindsOf(tag) : HTML_INSIDE[foreign].has(tag) ? EDGE : 0;
  return { tag, attrs, foreign, kinds, parent: undefined, children: [] };
};

/** A second `<html>` or `<body>` adds the attributes the first did not write. */
const merge = (into: HtmlNode | undefined, attrs: HtmlAttributes): void => {
  if (into === undefined) return;
  for (const [name, value] of Object.entries(attrs)) {
    if (!Object.hasOwn(into.attrs, name)) into.attrs[name] = value;
  }
};

/** The `<html>` element of `html`, with a `<head>` and a `<body>` whether or not it wrote them. */
export function parseHtml(html: string): HtmlNode {
  const root = element('html');
  /** The elements still open, outermost first. */
  const open: HtmlNode[] = [root];
  let head: HtmlNode | undefined;
  let body: HtmlNode | undefined;
  let form: HtmlNode | undefined;
  /** A page with no doctype keeps a `<table>` inside the `<p>` before it. */
  let quirks = true;
  const current = (): HtmlNode => open.at(-1) ?? root;
  /** The innermost open element that is `wanted`, unless one of the `stops` is reached first. */
  const innermost = (wanted: string | number, stops: number): HtmlNode | undefined => {
    for (let at = open.length - 1; at >= 0; at -= 1) {
      const node = open[at];
      if (node === undefined) return undefined;
      const found = typeof wanted === 'string' ? node.tag === wanted : (node.kinds & wanted) !== 0;
      if (found && node.foreign === undefined) return node;
      if ((node.kinds & (stops | EDGE)) !== 0) return undefined;
    }
    return undefined;
  };
  const inTemplate = (): boolean => open.some((node) => node.tag === 'template');
  const inSelect = (): boolean => innermost('select', TABLE_SCOPE) !== undefined;
  /** Whether what comes next is part of a drawing, and not of the page round it. */
  const drawing = (): HtmlNode['foreign'] => {
    const { foreign, kinds } = current();
    return kinds === EDGE ? undefined : foreign;
  };

  const popTo = (length: number): void => {
    while (open.length > length) {
      const node = open.pop();
      if (node?.foreign === undefined && MARKED.has(node?.tag ?? '')) formatting.unmark();
    }
  };
  /** Closes `node` and everything open inside it. */
  const close = (node: HtmlNode | undefined): void => {
    if (node !== undefined) popTo(open.lastIndexOf(node));
  };
  const closeLast = (): void => popTo(open.length - 1);
  const closeImplied = (but?: string): void => {
    for (let node = current(); node.foreign === undefined && node.tag !== but; node = current()) {
      if (!IMPLIED.has(node.tag)) return;
      closeLast();
    }
  };
  const leaveDrawing = (): void => {
    while (drawing() !== undefined) closeLast();
  };

  /** Where the standard puts `child`: in the open element, or before the table it cannot be in. */
  const place = (child: HtmlNode | string, inTable = false, target = current()): void => {
    const fostered = !inTable && target.foreign === undefined && FOSTERING.has(target.tag);
    const table = fostered ? innermost('table', DOCUMENT_SCOPE) : undefined;
    const parent = table?.parent ?? target;
    if (typeof child !== 'string') child.parent = parent;
    if (table?.parent === undefined) parent.children.push(child);
    else parent.children.splice(parent.children.lastIndexOf(table), 0, child);
  };
  const insert = (node: HtmlNode, inTable = false): void => {
    // At the limit an element ends the one before it: a sibling, and still with its own text.
    if (open.length >= MAX_DEPTH) closeLast();
    place(node, inTable);
    open.push(node);
    if (node.foreign === undefined && MARKED.has(node.tag)) formatting.mark();
  };
  const formatting = formattingList({
    open,
    insert,
    popTo,
    placeIn: (target, child) => place(child, false, target),
    reachable: (node) => innermost(node.tag, SCOPE) !== undefined,
    size: html.length,
  });
  const reopen = (): void => {
    if (open.length < MAX_DEPTH - MAX_HELD) formatting.reopen();
  };

  const openHead = (attrs?: HtmlAttributes): HtmlNode => {
    if (head !== undefined) return head;
    head = element('head', attrs);
    insert(head);
    return head;
  };
  const openBody = (attrs?: HtmlAttributes): void => {
    openHead();
    popTo(1);
    body = element('body', attrs);
    insert(body);
  };

  /** Closes up to the element `tag` belongs in, and opens the ones the page left out. */
  const openTablePart = (tag: string): void => {
    const cell = tag === 'td' || tag === 'th';
    const holder = innermost(holderOf(tag), TABLE_SCOPE);
    if (holder === undefined) {
      close(innermost(cell ? CELL : tag, TABLE_SCOPE));
    } else if (holder.tag === 'table' && cell) {
      openTablePart('tr');
      insert(element('tr'), true);
    } else {
      popTo(open.lastIndexOf(holder) + 1);
      if (holder.tag === 'table' && tag === 'tr') insert(element('tbody'), true);
      if (holder.tag === 'table' && tag === 'col') insert(element('colgroup'), true);
    }
  };

  /** Ends the list item before this one, but never across the list this one is in. */
  const closeItem = (item: number): void => {
    for (let at = open.length - 1; at >= 0; at -= 1) {
      const node = open[at];
      if (node === undefined || (node.kinds & item) !== 0) {
        close(node);
        return;
      }
      if ((node.kinds & SPECIAL) !== 0 && !IN_AN_ITEM.has(node.tag)) return;
    }
  };

  /** Closes what `tag` does not stand inside. `false`: a browser ignores the tag itself. */
  const makeRoom = (tag: string): boolean => {
    if (tag === 'li') closeItem(ITEM);
    else if (tag === 'dd' || tag === 'dt') closeItem(DEFINITION);
    else if (tag === 'button') close(innermost('button', SCOPE));
    else if (tag === 'a' && formatting.holds('a')) formatting.close('a');
    else if (tag === 'nobr' && innermost('nobr', SCOPE) !== undefined) formatting.close('nobr');
    else if (RUBY.has(tag) && innermost('ruby', SCOPE) !== undefined) {
      closeImplied(tag === 'rp' || tag === 'rt' ? 'rtc' : undefined);
    } else if ((tag === 'select' || tag === 'input') && inSelect()) {
      close(innermost('select', TABLE_SCOPE));
      if (tag === 'select') return false;
    } else if ((tag === 'option' || tag === 'optgroup' || tag === 'hr') && inSelect()) {
      closeImplied(tag === 'option' ? 'optgroup' : undefined);
    } else if ((tag === 'option' || tag === 'optgroup') && current().tag === 'option') {
      closeLast();
    }
    if (CLOSES_P.has(tag) && !(quirks && tag === 'table')) close(innermost('p', BUTTON_SCOPE));
    if (HEADINGS.has(tag) && HEADINGS.has(current().tag)) closeLast();
    return true;
  };

  /** A tag before the body: `true` when that settles it. */
  const beforeBody = (tag: string, attrs: HtmlAttributes): boolean => {
    if (tag === 'head') openHead(attrs);
    else if (tag === 'body') openBody(attrs);
    else if (!HEAD_TAGS.has(tag)) openBody();
    else if (current() !== openHead()) open.push(openHead());
    return tag === 'head' || tag === 'body';
  };

  const startInBody = (tag: string, attrs: HtmlAttributes): void => {
    const context = innermost(TABLE_CONTEXT, DOCUMENT_SCOPE)?.tag;
    const betweenCells = context !== undefined && !['td', 'th', 'caption'].includes(context);
    const node = element(tag, attrs);
    if (TABLE_PARTS.has(tag)) {
      openTablePart(tag);
      insert(node, true);
      if (tag === 'col') closeLast();
      return;
    }
    if (current().tag === 'colgroup') closeLast();
    if (tag === 'table' && betweenCells) close(innermost('table', TABLE_SCOPE));
    if (tag === 'form') {
      if (form !== undefined) return;
      form = node;
      // Between a table's cells a form is there and holds nothing: its fields are in the cells.
      if (betweenCells) {
        place(node, true);
        return;
      }
    }
    if (!makeRoom(tag)) return;
    const hidden = tag === 'input' && attrs['type']?.toLowerCase() === 'hidden';
    if (!hidden && !PLAIN.has(tag)) reopen();
    insert(node, hidden || tag === 'style' || tag === 'script' || tag === 'template');
    if (FORMATTING.has(tag)) formatting.add(node);
    if (VOID_TAGS.has(tag)) closeLast();
  };

  const start = (written: string, attrs: HtmlAttributes, selfClosing: boolean): void => {
    const tag = written === 'image' && drawing() === undefined ? 'img' : written;
    if (tag === 'html') {
      if (!inTemplate()) merge(root, attrs);
      return;
    }
    if (body === undefined && !inTemplate() && beforeBody(tag, attrs)) return;
    if (tag === 'head' || tag === 'body') {
      if (tag === 'body' && !inTemplate()) merge(body, attrs);
      return;
    }
    if (drawing() !== undefined && ENDS_DRAWING.has(tag)) leaveDrawing();
    const inside = drawing() ?? (tag === 'svg' || tag === 'math' ? tag : undefined);
    if (inside === undefined) {
      startInBody(tag, attrs);
      return;
    }
    if (drawing() === undefined) reopen();
    insert(element(tag, attrs, inside));
    if (selfClosing) closeLast();
  };

  /** `</form>` ends the form alone: what the page left open inside it stays open after it. */
  const endForm = (): void => {
    const node = form;
    form = undefined;
    if (node === undefined || innermost('form', SCOPE) !== node) return;
    closeImplied();
    open.splice(open.lastIndexOf(node), 1);
  };

  const endInBody = (tag: string): void => {
    if (tag === 'form') endForm();
    else if (HEADINGS.has(tag)) close(innermost(HEADING, SCOPE));
    else if (tag === 'li') close(innermost('li', LIST_SCOPE));
    else if (tag === 'p') close(innermost('p', BUTTON_SCOPE));
    else if (tag === 'dd' || tag === 'dt' || CLOSES_OWN.has(tag)) close(innermost(tag, SCOPE));
    else if (tag === 'table' || TABLE_PARTS.has(tag)) close(innermost(tag, TABLE_SCOPE));
    else if (tag === 'template') close(innermost('template', EDGE));
    else if (!FORMATTING.has(tag) || !formatting.close(tag)) close(innermost(tag, SPECIAL));
  };

  /** Neither ends the body: what a page writes after `</body>` still belongs to it. */
  const endOfPage = (tag: string): void => {
    if (body !== undefined || inTemplate()) return;
    openHead();
    if (tag === 'head') popTo(1);
    else openBody();
  };

  /** Closes an element of a drawing. `false`: none is open under that name. */
  const endInDrawing = (tag: string): boolean => {
    for (let at = open.length - 1; open[at]?.foreign !== undefined; at -= 1) {
      if (open[at]?.tag !== tag) continue;
      popTo(at);
      return true;
    }
    return false;
  };

  const end = (tag: string): void => {
    if (tag === 'html' || tag === 'head' || tag === 'body') {
      endOfPage(tag);
      return;
    }
    if (tag === 'col') return;
    if (current().tag === 'colgroup') closeLast();
    if (tag === 'colgroup' || endInDrawing(tag)) return;
    if (tag === 'br' || (tag === 'p' && innermost('p', BUTTON_SCOPE) === undefined)) {
      // An end tag with nothing to end makes the element, once there is a body to make it in.
      if (tag === 'p' && body === undefined && !inTemplate()) return;
      leaveDrawing();
      start(tag, element(tag).attrs, false);
      if (tag === 'br') return;
    }
    endInBody(tag);
  };

  const text = (characters: string): void => {
    const { tag, foreign } = current();
    if (foreign === undefined && TEXT_ONLY.has(tag)) {
      place(characters);
      return;
    }
    const blank = BLANK.test(characters);
    const inHead = body === undefined && !inTemplate();
    if (inHead && blank && head === undefined) return;
    if (inHead && !blank) openBody();
    if (!blank && current().tag === 'colgroup') closeLast();
    const inTable = blank && FOSTERING.has(current().tag);
    if (body !== undefined && !inTable && drawing() === undefined) reopen();
    place(characters, inTable);
  };

  const doctype = (): void => {
    if (head === undefined) quirks = false;
  };
  tokenizeHtml(html, { foreign: () => drawing() !== undefined, doctype, start, end, text });
  if (body === undefined) openBody();
  return root;
}
