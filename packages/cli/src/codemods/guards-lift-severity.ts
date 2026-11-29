// The one edit that makes an app's copy of a shipped guard gate: drop the `severity: 'warning'`
// property of the exported `guard` object, read structurally — any quote, any spot in the object —
// on masked text, so a comment or a string that says it is never the property. A form this cannot
// read (a spread, a computed severity, a guard that is not an object literal) is reported, not guessed.

import { maskLiterals } from '@ultimat3/core';

export type SeverityLift =
  | { readonly kind: 'gates' }
  | { readonly kind: 'lifted'; readonly source: string }
  | { readonly kind: 'unreadable'; readonly reason: string };

const GUARD_EXPORT = /\bexport\s+const\s+guard\b[^=;]*=\s*/;
const KEY = /^(?:([A-Za-z_$][\w$]*)|(['"])([^'"]*)\2)\s*(:?)/;
const LITERAL = /^(['"`])(error|warning)\1$/;

interface Property {
  readonly name: string | undefined;
  readonly start: number;
  /** Just past the value, before any `,`. */
  readonly end: number;
  readonly value: string;
  readonly spread: boolean;
}

/** The top-level properties of the object literal opening at `open`, or `undefined` unclosed. */
function properties(source: string, masked: string, open: number): Property[] | undefined {
  const found: Property[] = [];
  let depth = 0;
  let start = open + 1;
  const close = (end: number): void => {
    const lead = masked.slice(start, end).search(/\S/);
    if (lead === -1) return;
    const at = start + lead;
    const text = source.slice(at, end);
    const key = KEY.exec(masked.slice(at, end)) === null ? null : KEY.exec(text);
    const valueAt = key === null || key[4] === '' ? at : at + key[0].length;
    const tail = masked.slice(at, end).trimEnd().length;
    found.push({
      name: key === null ? undefined : (key[1] ?? key[3]),
      start: at,
      end: at + tail,
      value: source.slice(valueAt, at + tail).trim(),
      spread: text.startsWith('...'),
    });
  };
  for (let index = open; index < masked.length; index += 1) {
    const char = masked[index];
    if (char === '(' || char === '{' || char === '[') depth += 1;
    else if (char === ')' || char === '}' || char === ']') {
      depth -= 1;
      if (depth === 0) {
        close(index);
        return found;
      }
    } else if (depth === 1 && char === ',') {
      close(index);
      start = index + 1;
    }
  }
  return undefined;
}

/** `source` without the property: its whole line when it stands alone on one, else just its text. */
function without(source: string, property: Property): string {
  const comma = source.indexOf(',', property.end);
  const hasComma = comma !== -1 && /^\s*$/.test(source.slice(property.end, comma));
  let from = property.start;
  let to = hasComma ? comma + 1 : property.end;
  const lineStart = source.lastIndexOf('\n', from - 1) + 1;
  const newline = source.indexOf('\n', to);
  const lineEnd = newline === -1 ? source.length : newline;
  if (/^\s*$/.test(source.slice(lineStart, from)) && /^\s*$/.test(source.slice(to, lineEnd))) {
    return source.slice(0, lineStart) + source.slice(lineEnd + 1);
  }
  // A comment after it on the line stays; only the blank run before that goes.
  if (hasComma) to += /^[ \t]*/.exec(source.slice(to))?.[0].length ?? 0;
  else {
    // The last property and no trailing comma: the separator before it goes instead.
    const before = source.lastIndexOf(',', from);
    if (before !== -1) from = before;
  }
  return source.slice(0, from) + source.slice(to);
}

/** The copy with its exported guard gating, or why this cannot say. */
export function liftSeverity(source: string): SeverityLift {
  const masked = maskLiterals(source);
  const head = GUARD_EXPORT.exec(masked);
  const open = head === null ? -1 : head.index + head[0].length;
  if (head === null || masked[open] !== '{') {
    return /\bseverity\b/.test(masked)
      ? { kind: 'unreadable', reason: 'its exported `guard` is not an object literal' }
      : { kind: 'gates' };
  }
  const props = properties(source, masked, open);
  if (props === undefined) {
    return { kind: 'unreadable', reason: 'its exported `guard` object does not close' };
  }
  const severity = props.find((property) => property.name === 'severity');
  if (severity === undefined) {
    return props.some((property) => property.spread)
      ? { kind: 'unreadable', reason: 'its exported `guard` spreads another object' }
      : { kind: 'gates' };
  }
  const literal = LITERAL.exec(severity.value);
  if (literal === null) {
    return {
      kind: 'unreadable',
      reason: `its exported \`guard\`'s severity is \`${severity.value}\`, not a literal`,
    };
  }
  if (literal[2] === 'error') return { kind: 'gates' };
  return { kind: 'lifted', source: without(source, severity) };
}
