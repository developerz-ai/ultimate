// A parsed page as something a selector can be asked of: its elements in document order, the text
// each holds, and markup with every tag written out for Bun's own `HTMLRewriter` to match against.
// The matching is Bun's and the tree is ours, so neither has to be written twice.

import { VOID_TAGS } from './html-rules';
import type { HtmlNode } from './html-tree';
import { parseHtml } from './html-tree';

export interface HtmlEntry {
  readonly node: HtmlNode;
  /** Where this entry stands in `entries`, and the first one after everything inside it. */
  readonly index: number;
  readonly end: number;
  /** `textContent`, each run of white space one space and none at the ends, as a snapshot has it. */
  readonly text: string;
  /** `textContent` as written. */
  readonly raw: string;
}

export interface HtmlDocument {
  /** Every element, in document order. What a `<template>` holds is not in a page's document. */
  readonly entries: readonly HtmlEntry[];
  /** The entries `selector` matches, in document order. */
  select(selector: string): Promise<readonly HtmlEntry[]>;
  /** The first element with this `id`. */
  byId(id: string): HtmlEntry | undefined;
}

/** The entry's own index, first in its tag. No CSS selector can spell it, and no page's wins. */
const INDEX = '~';

const attribute = (name: string, value: string): string => {
  if (!value.includes('"')) return ` ${name}="${value}"`;
  // References are not decoded by the matcher, so a value keeps its own characters where it can.
  return value.includes("'")
    ? ` ${name}="${value.replaceAll('"', '&quot;')}"`
    : ` ${name}='${value}'`;
};

/**
 * Elements `HTMLRewriter` reads in a mode of its own: the content of a `<style>` as text, even
 * inside a drawing, and past an `<svg>` it reports no `<title>` that follows an end tag (Bun 1.5.0).
 * The tree has settled all of that, so the matcher sees them under a name with no such meaning.
 */
const MODAL = 'svg math title style script textarea noscript iframe xmp noembed noframes plaintext';
const isModal = new RegExp(`^(?:${MODAL.replaceAll(' ', '|')})$`, 'i');
const plainTag = (tag: string): string => (isModal.test(tag) ? `${tag}_` : tag);
/** Their names in a selector: not a class, an id, an attribute or a quoted value spelled like one. */
const MODAL_NAME = new RegExp(
  `"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|\\[[^\\]"']*|(?<![\\w\\\\.#:-])(?:${MODAL.replaceAll(' ', '|')})(?![\\w-])`,
  'gi',
);

const openTag = ({ tag, attrs }: HtmlNode, index: number): string => {
  let written = `<${plainTag(tag)}${attribute(INDEX, String(index))}`;
  for (const [name, value] of Object.entries(attrs)) written += attribute(name, value);
  return `${written}>`;
};

/**
 * The page's text once, and where each element's begins and ends in it. Elements nest, so joining
 * each one's own would write the innermost text again for every element round it.
 */
const textLine = () => {
  const pieces: string[] = [];
  const from: number[] = [];
  const to: number[] = [];
  let length = 0;
  let whole: string | undefined;
  return {
    write(piece: string): void {
      pieces.push(piece);
      length += piece.length;
    },
    open(index: number): void {
      from[index] = length;
    },
    close(index: number): void {
      to[index] = length;
    },
    of(index: number): string {
      whole ??= pieces.join('');
      return whole.slice(from[index], to[index]);
    },
  };
};

export function htmlDocument(html: string): HtmlDocument {
  const nodes: HtmlNode[] = [];
  const ends: number[] = [];
  const raw = textLine();
  const flat = textLine();
  let blank = false;
  let markup = '';
  // An explicit stack: a page chooses how deep it nests, and a call per level is a stack overflow.
  const walk: (HtmlNode | string | number)[] = [parseHtml(html)];
  for (let next = walk.pop(); next !== undefined; next = walk.pop()) {
    if (typeof next === 'string') {
      raw.write(next);
      const collapsed = next.replaceAll(/\s+/g, ' ');
      // A run of white space may go on from one element into the next: still one space.
      flat.write(blank && collapsed.startsWith(' ') ? collapsed.slice(1) : collapsed);
      blank = collapsed.endsWith(' ');
    } else if (typeof next === 'number') {
      ends[next] = nodes.length;
      raw.close(next);
      flat.close(next);
      const tag = nodes[next]?.tag ?? '';
      if (!VOID_TAGS.has(tag)) markup += `</${plainTag(tag)}>`;
    } else {
      const index = nodes.push(next) - 1;
      raw.open(index);
      flat.open(index);
      markup += openTag(next, index);
      walk.push(index);
      if (next.tag === 'template') continue;
      for (let at = next.children.length - 1; at >= 0; at -= 1) {
        const child = next.children[at];
        if (child !== undefined) walk.push(child);
      }
    }
  }
  const entries = nodes.map(
    (node, index): HtmlEntry => ({
      node,
      index,
      end: ends[index] ?? index + 1,
      get text(): string {
        return flat.of(index).trim();
      },
      get raw(): string {
        return raw.of(index);
      },
    }),
  );
  let ids: Map<string, HtmlEntry> | undefined;
  return {
    entries,
    async select(selector): Promise<readonly HtmlEntry[]> {
      const found: HtmlEntry[] = [];
      const matcher = new HTMLRewriter().on(selector.replace(MODAL_NAME, plainTag), {
        element(match): void {
          const entry = entries[Number(match.getAttribute(INDEX))];
          if (entry !== undefined) found.push(entry);
        },
      });
      await matcher.transform(new Response(markup)).text();
      return found;
    },
    byId(id): HtmlEntry | undefined {
      // Written from the end, so the first of two with one id is the one that stays.
      ids ??= new Map(entries.toReversed().map((entry) => [entry.node.attrs['id'] ?? '', entry]));
      return ids.get(id);
    },
  };
}
