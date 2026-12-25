// What markup alone says about an element being shown and enabled: its own attributes, its inline
// style, and a browser's stylesheet for the tags it never shows. A page's own stylesheet is not
// read, so a class that hides an element is a question for the browser driver.

import { words } from './html-rules';
import type { HtmlAttributes } from './html-tokens';
import type { HtmlNode } from './html-tree';

/** Elements that have a `disabled` property. On any other the attribute says nothing. */
const DISABLEABLE = words('button fieldset input link optgroup option select textarea');

/** What a browser never shows, whatever the page holds. */
const NEVER_SHOWN = words(
  'area base datalist head link meta noembed noframes param rp script style template title',
);

const IMPORTANT = /!\s*important\s*$/i;
/** All an inline `style` is read for. */
const READ = words('display opacity visibility');

/** What an inline `style` gives each: the last one written, and `!important` before it. */
const declared = (style: string): ReadonlyMap<string, string> => {
  const found = new Map<string, string>();
  const important = new Set<string>();
  for (const declaration of style.split(';')) {
    const colon = declaration.indexOf(':');
    const property = declaration.slice(0, colon).trim().toLowerCase();
    if (!READ.has(property)) continue;
    const weighty = IMPORTANT.test(declaration);
    if (important.has(property) && !weighty) continue;
    if (weighty) important.add(property);
    const value = declaration.slice(colon + 1).replace(IMPORTANT, '');
    found.set(property, value.trim().toLowerCase());
  }
  return found;
};

/**
 * Read once per element, however many ask: `visibility` is asked of everything round an element. By
 * its attributes, which the copies of an unclosed `<b>` share (`html-formatting.ts`).
 */
const styles = new WeakMap<HtmlAttributes, ReadonlyMap<string, string>>();
const styled = ({ attrs }: HtmlNode, property: string): string | undefined => {
  const style = styles.get(attrs) ?? declared(attrs['style'] ?? '');
  styles.set(attrs, style);
  return style.get(property);
};

const shownByDefault = ({ tag, attrs, foreign }: HtmlNode): boolean => {
  if (foreign !== undefined) return true;
  if (NEVER_SHOWN.has(tag) || attrs['popover'] !== undefined) return false;
  if (tag === 'dialog') return attrs['open'] !== undefined;
  if (tag === 'audio' && attrs['controls'] === undefined) return false;
  return attrs['hidden'] === undefined || attrs['hidden'].toLowerCase() === 'until-found';
};

/** Whether the element itself makes a box. An ancestor that makes none is not asked. */
const displayed = (node: HtmlNode): boolean => {
  if (node.tag === 'input' && node.attrs['type']?.toLowerCase() === 'hidden') return false;
  const display = styled(node, 'display');
  return display === undefined ? shownByDefault(node) : display !== 'none';
};

const veils = new WeakMap<HtmlNode, boolean>();
/** `visibility` is inherited: the nearest element that says anything decides. */
const veiled = (node: HtmlNode | undefined): boolean => {
  if (node === undefined) return false;
  const known = veils.get(node);
  if (known !== undefined) return known;
  const own = styled(node, 'visibility');
  const answer = own === undefined || own === 'inherit' ? veiled(node.parent) : own === 'hidden';
  veils.set(node, answer);
  return answer;
};

/** `ElementSnapshot.visible`, by the three properties `snapshotExpression` reads in a browser. */
export const markupVisible = (node: HtmlNode): boolean =>
  displayed(node) && !veiled(node) && Number.parseFloat(styled(node, 'opacity') ?? '1') !== 0;

export const markupEnabled = ({ tag, attrs }: HtmlNode): boolean =>
  !(attrs['disabled'] !== undefined && DISABLEABLE.has(tag)) && attrs['aria-disabled'] !== 'true';

const pruned = new WeakMap<HtmlNode, boolean>();
/** Whether the element, or anything round it, takes it out of the tree a screen reader is given. */
const hiddenWhole = (node: HtmlNode | undefined): boolean => {
  if (node === undefined) return false;
  const known = pruned.get(node);
  if (known !== undefined) return known;
  const answer =
    node.attrs['aria-hidden'] === 'true' || !displayed(node) || hiddenWhole(node.parent);
  pruned.set(node, answer);
  return answer;
};

/**
 * Whether a screen reader is told of the element: not where it or anything round it has `hidden`,
 * `aria-hidden` or `display: none`, nor under `visibility: hidden` until a `visible` inside it.
 */
export const markupAnnounced = (node: HtmlNode): boolean => !veiled(node) && !hiddenWhole(node);
