// The app formatter's indent and width, for a codemod that prints new lines rather than editing a
// span in place: Biome's own defaults (a tab, 80 columns) where `biome.json(c)` says nothing, so a
// printed line lands as `x verify`'s lint would have written it, or is not written at all.

import type { CodemodApp } from './codemod';
import type { AstNode } from './filtered-write-chain-ast';
import { appLineWidth, walk } from './filtered-write-chain-ast';

export interface AppFormat {
  /** One level of indent: a tab, or `indentWidth` spaces. */
  readonly unit: string;
  /** How many columns a tab counts for. */
  readonly tabWidth: number;
  readonly width: number;
}

const section = (value: unknown, key: string): Record<string, unknown> => {
  const found = typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
  return typeof found === 'object' && found !== null ? (found as Record<string, unknown>) : {};
};

export async function appFormat(app: CodemodApp): Promise<AppFormat> {
  const width = await appLineWidth(app);
  let config: unknown = {};
  for (const path of ['biome.json', 'biome.jsonc']) {
    const text = await app.read(path);
    if (text === undefined) continue;
    try {
      config = Bun.JSONC.parse(text);
    } catch {
      config = {};
    }
    break;
  }
  const js = section(section(config, 'javascript'), 'formatter');
  const all = section(config, 'formatter');
  const style = Reflect.get(js, 'indentStyle') ?? Reflect.get(all, 'indentStyle') ?? 'tab';
  const size = Reflect.get(js, 'indentWidth') ?? Reflect.get(all, 'indentWidth') ?? 2;
  const tabWidth = typeof size === 'number' && Number.isInteger(size) && size > 0 ? size : 2;
  return { unit: style === 'space' ? ' '.repeat(tabWidth) : '\t', tabWidth, width };
}

/** Whether every line of `text` keeps within the formatter's width. */
export const fitsWidth = (text: string, format: AppFormat): boolean =>
  text
    .split('\n')
    .every((line) => line.replaceAll('\t', ' '.repeat(format.tabWidth)).length <= format.width);

/** A string or template literal spanning lines: its line starts are its bytes, never indent. */
function holdsMultilineLiteral(source: string, node: AstNode): boolean {
  let found = false;
  walk(node, ({ node: inner }) => {
    if (inner.type !== 'TemplateLiteral' && inner.type !== 'StringLiteral') return;
    if (source.slice(inner.start, inner.end).includes('\n')) found = true;
  });
  return found;
}

/**
 * A node's text moved to `indent`: its first line at `indent`, every later line shifted by the
 * step its own line's indentation takes. Undefined when a later line does not start with that
 * indentation, or a literal spans lines (shifting it would change the string).
 */
export function reindent(source: string, node: AstNode, indent: string): string | undefined {
  if (holdsMultilineLiteral(source, node)) return undefined;
  const lineStart = source.lastIndexOf('\n', node.start - 1) + 1;
  // The indentation of the line it starts on: a call's argument shifts with its statement.
  const own = /^[ \t]*/.exec(source.slice(lineStart, node.start))?.[0] ?? '';
  const lines = source.slice(node.start, node.end).split('\n');
  const moved = [`${indent}${lines[0]}`];
  for (const line of lines.slice(1)) {
    if (line.trim() === '') moved.push('');
    else if (line.startsWith(own)) moved.push(`${indent}${line.slice(own.length)}`);
    else return undefined;
  }
  return moved.join('\n');
}
