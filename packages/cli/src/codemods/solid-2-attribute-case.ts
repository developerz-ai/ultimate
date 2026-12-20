// major 32: Solid 2 maps no DOM attribute alias — a native tag takes the lowercase HTML spelling
// (`tabindex`, not `tabIndex`). Solid 1's camelCase spellings on an app's native JSX tags are
// renamed; a component's prop is its own API and keeps its name, even one shared with a DOM attribute.
// The `legacy-jsx-attribute` shipped guard reports what this leaves, in any later edit.

import { LEGACY_DOM_ATTRIBUTES } from '../templates/guard-legacy-jsx-attribute';
import type { Codemod, CodemodApp, CodemodResult } from './codemod';
import { mergeResults } from './engine-edits';
import {
  type AstNode,
  applyEdits,
  child,
  children,
  field,
  parseSource,
  type TextEdit,
  walk,
} from './filtered-write-chain-ast';

const LEGACY = new RegExp(`\\b(?:${Object.keys(LEGACY_DOM_ATTRIBUTES).join('|')})\\b`);
const NOTHING: CodemodResult = { changed: [], skipped: [] };

/** A plain JSX name: never a member (`ui.Input`) or a namespaced one (`svg:a`). */
const jsxName = (node: AstNode | undefined): string | undefined => {
  const name = node?.type === 'JSXIdentifier' ? field(node, 'name') : undefined;
  return typeof name === 'string' ? name : undefined;
};

/** A native tag: its initial is a letter with a lowercase form, and it is that form. */
const isNative = (tag: string): boolean => {
  const first = tag[0] ?? '';
  return first !== first.toUpperCase() && first === first.toLowerCase();
};

function renames(opening: AstNode): readonly TextEdit[] {
  const tag = jsxName(child(opening, 'name'));
  if (tag === undefined || !isNative(tag)) return [];
  const edits: TextEdit[] = [];
  for (const attribute of children(opening, 'attributes')) {
    const name = child(attribute, 'name');
    const spelling = jsxName(name);
    if (name === undefined || spelling === undefined) continue;
    if (!Object.hasOwn(LEGACY_DOM_ATTRIBUTES, spelling)) continue;
    edits.push({ start: name.start, end: name.end, text: LEGACY_DOM_ATTRIBUTES[spelling] ?? '' });
  }
  return edits;
}

async function migrate(app: CodemodApp, path: string): Promise<CodemodResult> {
  const source = await app.read(path);
  if (source === undefined || !LEGACY.test(source)) return NOTHING;
  const ast = await parseSource(source, path);
  if (ast === undefined) {
    const reason = `could not parse this JSX, so its native camelCase DOM attributes were left alone; lowercase ${Object.keys(LEGACY_DOM_ATTRIBUTES).join(', ')} on native tags by hand`;
    return { changed: [], skipped: [{ path, reason }] };
  }
  const edits: TextEdit[] = [];
  walk(ast, ({ node }) => {
    if (node.type === 'JSXOpeningElement') edits.push(...renames(node));
  });
  if (edits.length === 0) return NOTHING;
  await app.write(path, applyEdits(source, edits));
  return { changed: [path], skipped: [] };
}

export const codemod: Codemod = {
  id: 'solid-2-attribute-case',
  since: '32.0.0',
  shippedIn: '33.1.0',
  summary:
    "Solid 1's camelCase DOM attributes on native JSX tags become the lowercase spellings; component props keep theirs",
  async run(app) {
    const results: CodemodResult[] = [];
    for (const path of await app.glob('{apps,packages}/**/*.{tsx,jsx}')) {
      if (!path.includes('/node_modules/')) results.push(await migrate(app, path));
    }
    return mergeResults(results);
  },
};
