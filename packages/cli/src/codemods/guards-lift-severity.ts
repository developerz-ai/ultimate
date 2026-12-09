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
const SEVERITY_ACCESSOR = /^(?:get|set)\s+(?:severity|(['"])severity\1)\s*\(/;
const WARNING_LITERAL = /^(['"`])warning\1$/;

interface Property {
  readonly name: string | undefined;
  readonly start: number;
  /** Just past the value, before any `,`. */
  readonly end: number;
  readonly value: string;
  readonly spread: boolean;
  /** `[expr]: …` — whatever key it evaluates to, possibly `severity`. */
  readonly computed: boolean;
  /** The top-level `,` that ends it, read on masked text — never one inside a comment. */
  readonly comma: number | undefined;
}

/** The top-level properties of the object literal opening at `open`, or `undefined` unclosed. */
function properties(source: string, masked: string, open: number): Property[] | undefined {
  const found: Property[] = [];
  let depth = 0;
  let start = open + 1;
  const close = (end: number, comma: number | undefined): void => {
    const lead = masked.slice(start, end).search(/\S/);
    if (lead === -1) return;
    const at = start + lead;
    const text = source.slice(at, end);
    const key = KEY.exec(masked.slice(at, end)) === null ? null : KEY.exec(text);
    const valueAt = key === null || key[4] === '' ? at : at + key[0].length;
    const tail = masked.slice(at, end).trimEnd().length;
    found.push({
      name: SEVERITY_ACCESSOR.test(text) ? 'severity' : (key?.[1] ?? key?.[3]),
      start: at,
      end: at + tail,
      value: source.slice(valueAt, at + tail).trim(),
      spread: text.startsWith('...'),
      computed: masked[at] === '[',
      comma,
    });
  };
  for (let index = open; index < masked.length; index += 1) {
    const char = masked[index];
    if (char === '(' || char === '{' || char === '[') depth += 1;
    else if (char === ')' || char === '}' || char === ']') {
      depth -= 1;
      if (depth === 0) {
        close(index, undefined);
        return found;
      }
    } else if (depth === 1 && char === ',') {
      close(index, index);
      start = index + 1;
    }
  }
  return undefined;
}

/** `ranges` cut out of `source`; where a cut leaves two blank runs touching, the second goes. */
function cut(source: string, ranges: readonly (readonly [number, number])[]): string {
  let out = '';
  let copied = 0;
  for (const [from, to] of [...ranges].sort(([a], [b]) => a - b)) {
    const kept = source.slice(copied, from);
    out += /[ \t]$/.test(out) ? kept.replace(/^[ \t]+/, '') : kept;
    copied = to;
  }
  const rest = source.slice(copied);
  return out + (/[ \t]$/.test(out) ? rest.replace(/^[ \t]+/, '') : rest);
}

/**
 * `source` without the property and one separator — its own `,`, else the one before it — both as
 * the masked parse found them, so a comment beside it, commas and all, stays. A line the cut leaves
 * blank goes whole.
 */
function without(source: string, property: Property, before: Property | undefined): string {
  const comma = property.comma ?? before?.comma;
  const ranges: [number, number][] = [[property.start, property.end]];
  if (comma !== undefined) ranges.push([comma, comma + 1]);
  const text = cut(source, ranges);
  const at = comma !== undefined && comma < property.start ? property.start - 1 : property.start;
  const lineStart = text.lastIndexOf('\n', at - 1) + 1;
  const newline = text.indexOf('\n', lineStart);
  const lineEnd = newline === -1 ? text.length : newline;
  return /^\s*$/.test(text.slice(lineStart, lineEnd))
    ? text.slice(0, lineStart) + text.slice(lineEnd + 1)
    : text;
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
  // A spread may carry a severity, or be overridden by one: either way the result is not readable.
  if (props.some((property) => property.spread)) {
    return { kind: 'unreadable', reason: 'its exported `guard` spreads another object' };
  }
  if (props.some((property) => property.computed)) {
    return {
      kind: 'unreadable',
      reason: 'its exported `guard` has a computed key, which may be its severity',
    };
  }
  const index = props.findIndex((property) => property.name === 'severity');
  const severity = props[index];
  if (severity === undefined) return { kind: 'gates' };
  if (SEVERITY_ACCESSOR.test(severity.value)) {
    return {
      kind: 'unreadable',
      reason: "its exported `guard`'s severity is an accessor",
    };
  }
  if (!WARNING_LITERAL.test(severity.value)) {
    return {
      kind: 'unreadable',
      reason: `its exported \`guard\`'s severity is \`${severity.value}\`, not a warning literal`,
    };
  }
  return { kind: 'lifted', source: without(source, severity, props[index - 1]) };
}
