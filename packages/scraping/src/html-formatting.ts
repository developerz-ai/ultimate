// `<b>`, `<font>` and `<a>` that a page never closes, or closes across a block: the HTML standard's
// "list of active formatting elements" and its "adoption agency". A browser carries an unclosed
// `<b>` into every block after it and splits one that ends in the middle of a paragraph; pages
// written by hand rely on it, and their elements cannot be counted without it.

import { SPECIAL } from './html-rules';
import type { HtmlAttributes } from './html-tokens';
import type { HtmlNode } from './html-tree';

export const FORMATTING: ReadonlySet<string> = new Set(
  'a b big code em font i nobr s small strike strong tt u'.split(' '),
);

/** What the tree lends: its open elements, and the two ways it puts a node somewhere. */
export interface FormattingTree {
  readonly open: HtmlNode[];
  /** Places an element and opens it. */
  insert(node: HtmlNode): void;
  /** Closes the elements from `length` on. */
  popTo(length: number): void;
  /** Places a node as if `target` were the open element. */
  placeIn(target: HtmlNode, child: HtmlNode): void;
  /** Whether the end tag of `node` reaches it from here. */
  reachable(node: HtmlNode): boolean;
  /** Characters of the page, which its copies are measured against. */
  readonly size: number;
}

export interface FormattingList {
  /** A cell, a caption or an `<object>` opens: what is unclosed outside stays outside. */
  mark(): void;
  /** It closes, and takes what was left unclosed inside with it. */
  unmark(): void;
  add(node: HtmlNode): void;
  /** Reopens, here, everything unclosed that the last end tags took off the stack. */
  reopen(): void;
  /** Whether an unclosed `tag` is held since the last mark. */
  holds(tag: string): boolean;
  /** An end tag of a formatting element. `false`: none is held, so it is an ordinary end tag. */
  close(tag: string): boolean;
}

/** The standard keeps three of one kind; this bounds the kinds, which the page chooses. */
export const MAX_HELD = 64;
/** The standard's own bound on how many blocks one end tag is carried through. */
const MAX_ROUNDS = 8;

/**
 * One unclosed `<b>` with 32 KB of attributes before ten thousand paragraphs is ten thousand copies
 * of them. So the copies of a page together may weigh this many characters, and `COPY_FACTOR` times
 * the page; past that an unclosed one ends with its block, and every text is still read. Pages
 * people wrote stay below: five thousand short lines after one long `<font>` use 58% of it.
 */
const COPY_FREE = 262_144;
const COPY_FACTOR = 8;
/** What a copy weighs beside its attributes. */
const COPY_WEIGHT = 32;

const detach = (node: HtmlNode): void => {
  const siblings = node.parent?.children;
  siblings?.splice(siblings.lastIndexOf(node), 1);
  node.parent = undefined;
};

export function formattingList(tree: FormattingTree): FormattingList {
  const { open } = tree;
  let left = COPY_FREE + COPY_FACTOR * tree.size;
  /** Each element's attributes as one text, written once: every later `<b>` is compared with it. */
  const spellings = new WeakMap<HtmlAttributes, string>();
  const spelled = ({ attrs }: HtmlNode): string => {
    const known = spellings.get(attrs);
    if (known !== undefined) return known;
    const spelling = JSON.stringify(Object.entries(attrs).sort());
    spellings.set(attrs, spelling);
    return spelling;
  };
  /** The attributes are shared, not copied: nothing writes to those of a formatting element. */
  const copyOf = (node: HtmlNode): HtmlNode => {
    left -= COPY_WEIGHT + spelled(node).length;
    return { ...node, parent: undefined, children: [] };
  };
  /** `undefined` is a mark. */
  const held: (HtmlNode | undefined)[] = [];
  const drop = (from: (HtmlNode | undefined)[], node: HtmlNode): void => {
    const at = from.lastIndexOf(node);
    if (at !== -1) from.splice(at, 1);
  };
  const last = (tag: string): HtmlNode | undefined => {
    for (let at = held.length - 1; held[at] !== undefined; at -= 1) {
      if (held[at]?.tag === tag) return held[at];
    }
    return undefined;
  };

  /** One round: `false` when the end tag has nothing left to do. */
  const adopt = (tag: string): boolean => {
    const ended = last(tag);
    if (ended === undefined) return false;
    const at = open.lastIndexOf(ended);
    if (at === -1) {
      drop(held, ended);
      return false;
    }
    if (!tree.reachable(ended)) return false;
    const block = open.find((node, index) => index > at && (node.kinds & SPECIAL) !== 0);
    const around = open[at - 1];
    if (block === undefined || around === undefined || left <= 0) {
      tree.popTo(at);
      drop(held, ended);
      return false;
    }
    let bookmark = held.lastIndexOf(ended);
    let inner = block;
    let round = 0;
    for (let index = open.lastIndexOf(block) - 1; index > at; index -= 1) {
      const node = open[index];
      if (node === undefined) break;
      round += 1;
      if (round > 3) drop(held, node);
      const entry = held.lastIndexOf(node);
      if (entry === -1) {
        open.splice(index, 1);
        continue;
      }
      const copy = copyOf(node);
      held[entry] = copy;
      open[index] = copy;
      if (inner === block) bookmark = entry + 1;
      detach(inner);
      copy.children.push(inner);
      inner.parent = copy;
      inner = copy;
    }
    detach(inner);
    tree.placeIn(around, inner);
    const copy = copyOf(ended);
    for (const child of block.children) {
      if (typeof child !== 'string') child.parent = copy;
      copy.children.push(child);
    }
    block.children.length = 0;
    block.children.push(copy);
    copy.parent = block;
    const was = held.lastIndexOf(ended);
    held.splice(bookmark, 0, copy);
    held.splice(was < bookmark ? was : was + 1, 1);
    drop(open, ended);
    open.splice(open.lastIndexOf(block) + 1, 0, copy);
    return true;
  };

  return {
    mark: () => void held.push(undefined),
    unmark(): void {
      held.length = Math.max(0, held.lastIndexOf(undefined));
    },
    add(node): void {
      const since = held.lastIndexOf(undefined) + 1;
      const alike = held.slice(since).filter((other) => other?.tag === node.tag);
      const same =
        alike.length < 3
          ? []
          : alike.filter((other) => other !== undefined && spelled(other) === spelled(node));
      if (same.length >= 3 && same[0] !== undefined) drop(held, same[0]);
      else if (held.length - since >= MAX_HELD) held.splice(since, 1);
      held.push(node);
    },
    reopen(): void {
      if (left <= 0) return;
      let at = held.length;
      while (at > 0) {
        const entry = held[at - 1];
        if (entry === undefined || open.lastIndexOf(entry) !== -1) break;
        at -= 1;
      }
      for (; at < held.length; at += 1) {
        const entry = held[at];
        if (entry === undefined) continue;
        const copy = copyOf(entry);
        tree.insert(copy);
        held[at] = copy;
      }
    },
    holds: (tag) => last(tag) !== undefined,
    close(tag): boolean {
      const current = open.at(-1);
      if (current !== undefined && current.tag === tag && !held.includes(current)) {
        tree.popTo(open.length - 1);
        return true;
      }
      if (last(tag) === undefined) return false;
      for (let round = 0; round < MAX_ROUNDS && adopt(tag); round += 1);
      return true;
    },
  };
}
