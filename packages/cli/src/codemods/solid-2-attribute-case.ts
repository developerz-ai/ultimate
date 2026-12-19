// major 32: Solid 2's DOM renderer takes the lowercase HTML attribute spellings. An app's native
// JSX tags keep their old camelCase DOM attributes, so rename only those: a component's prop is its
// own API and stays exactly as written, even when it shares a name with a DOM attribute.

import type { BabelNode, BabelPath } from '@babel/core';
import type { Codemod, CodemodApp, CodemodResult } from './codemod';
import { mergeResults } from './engine-edits';
import { visitSolidSource } from './solid-2-source';

const NATIVE_NAMES: Readonly<Record<string, string>> = {
  minLength: 'minlength',
  maxLength: 'maxlength',
  tabIndex: 'tabindex',
  autoComplete: 'autocomplete',
  readOnly: 'readonly',
  autoFocus: 'autofocus',
  spellCheck: 'spellcheck',
  contentEditable: 'contenteditable',
  crossOrigin: 'crossorigin',
  noValidate: 'novalidate',
};
const LEGACY = new RegExp(`\\b(?:${Object.keys(NATIVE_NAMES).join('|')})\\b`);

type AttrNode = BabelNode & { readonly name?: BabelNode };
type OpeningNode = BabelNode & { readonly name?: BabelNode };
type AttrPath = BabelPath & { readonly node: AttrNode; readonly parent?: OpeningNode };

type Edit = { readonly start: number; readonly end: number; readonly text: string };

/** A lowercase native tag, never `<Component>` or `<ns:tag>`. */
function nativeTag(tag: BabelNode | undefined): boolean {
  if (tag?.type !== 'JSXIdentifier' || typeof tag.name !== 'string') return false;
  const first = tag.name[0];
  return first !== undefined && first === first.toLowerCase() && first !== first.toUpperCase();
}

async function migrate(app: CodemodApp, path: string): Promise<CodemodResult> {
  const source = await app.read(path);
  if (source === undefined || !LEGACY.test(source)) return { changed: [], skipped: [] };
  const edits: Edit[] = [];
  const parsed = await visitSolidSource(source, path, (visited) => {
    const { node, parent } = visited as AttrPath;
    if (node.type !== 'JSXAttribute' || parent?.type !== 'JSXOpeningElement') return;
    if (!nativeTag(parent.name)) return;
    const name = node.name;
    if (name?.type !== 'JSXIdentifier' || typeof name.name !== 'string') return;
    const to = Object.hasOwn(NATIVE_NAMES, name.name) ? NATIVE_NAMES[name.name] : undefined;
    if (to === undefined || typeof name.start !== 'number' || typeof name.end !== 'number') return;
    edits.push({ start: name.start, end: name.end, text: to });
  });
  if (!parsed) {
    return {
      changed: [],
      skipped: [
        {
          path,
          reason:
            'could not parse this JSX, so native camelCase DOM attributes were left alone; lowercase minLength, maxLength, tabIndex, autoComplete, readOnly, autoFocus, spellCheck, contentEditable, crossOrigin and noValidate on native tags by hand',
        },
      ],
    };
  }
  if (edits.length === 0) return { changed: [], skipped: [] };
  let next = source;
  for (const { start, end, text } of edits.sort((a, b) => b.start - a.start)) {
    next = next.slice(0, start) + text + next.slice(end);
  }
  if (next === source) return { changed: [], skipped: [] };
  await app.write(path, next);
  return { changed: [path], skipped: [] };
}

export const codemod: Codemod = {
  id: 'solid-2-attribute-case',
  since: '32.0.0',
  summary: 'lowercase Solid 1 DOM attribute spellings on native JSX tags, never on component props',
  async run(app) {
    const results: CodemodResult[] = [];
    for (const path of await app.glob('**/*.{tsx,jsx}')) {
      if (!path.includes('/node_modules/')) results.push(await migrate(app, path));
    }
    return mergeResults(results);
  },
};
