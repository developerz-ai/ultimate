#!/usr/bin/env bun
// Refuse frozen Date duration upper bounds and error durations in tests, which cannot measure real elapsed time.
//   bun run scripts/test-frozen-clock-span.ts [--json]
import { parseScriptArgs } from './lib/args';
import { corpus } from './lib/corpus';
import type { Finding, ScriptResult } from './lib/log';
import { report } from './lib/log';
import { repoRoot } from './lib/run';

type Value = 'instant' | 'span' | 'message' | undefined;
interface Token {
  readonly text: string;
  readonly at: number;
}

/** Templates are text except for interpolation, where executable expressions must remain visible. */
function tokens(source: string): Token[] {
  const out: Token[] = [];
  let at = 0;
  const push = (text: string, offset = at) => out.push({ text, at: offset });
  const code = (interpolation = false): void => {
    let braces = 0;
    while (at < source.length) {
      const ch = source[at] ?? '';
      if (/\s/.test(ch)) {
        at++;
        continue;
      }
      if (source.startsWith('//', at)) {
        const end = source.indexOf('\n', at);
        at = end < 0 ? source.length : end;
        continue;
      }
      if (source.startsWith('/*', at)) {
        const end = source.indexOf('*/', at + 2);
        at = end < 0 ? source.length : end + 2;
        continue;
      }
      if (ch === '"' || ch === "'") {
        const start = at++;
        while (at < source.length) {
          if (source[at++] === '\\') at++;
          else if (source[at - 1] === ch) break;
        }
        push('string', start);
        continue;
      }
      if (ch === '`') {
        push('string');
        at++;
        while (at < source.length) {
          if (source[at] === '\\') {
            at += 2;
            continue;
          }
          if (source[at] === '`') {
            at++;
            break;
          }
          if (source.startsWith('${', at)) {
            push('+');
            push('(');
            at += 2;
            code(true);
            push(')');
          } else at++;
        }
        continue;
      }
      // Only consume a complete, single-line regexp, never a JSX closer or division.
      const previous = out.at(-1)?.text ?? '';
      if (
        ch === '/' &&
        !(previous === '}' && source[at + 1] === '>') &&
        /^(?:|=|\(|\{|\}|,|:|return|=>|;)$/.test(previous)
      ) {
        let end = at + 1;
        let bracket = false;
        let closed = false;
        while (end < source.length) {
          const next = source[end++];
          if (/[\r\n\u2028\u2029]/.test(next ?? '')) break;
          if (next === '\\') {
            if (/[\r\n\u2028\u2029]/.test(source[end] ?? '')) break;
            end++;
          } else if (next === '[') bracket = true;
          else if (next === ']') bracket = false;
          else if (next === '/' && !bracket) {
            closed = true;
            break;
          }
        }
        if (closed) {
          const start = at;
          at = end;
          while (/[a-z]/i.test(source[at] ?? '') && at < source.length) at++;
          push('regex', start);
          continue;
        }
      }
      if (ch === '}' && interpolation && braces === 0) {
        at++;
        return;
      }
      if (ch === '{') braces++;
      if (ch === '}') braces--;
      const word = /^(?:[\w$]+|=>|<=|>=|===|==|!=|\?\.)/.exec(source.slice(at))?.[0] ?? ch;
      push(word);
      at += word.length;
    }
  };
  code();
  return out;
}

export function scanFrozenClockSpans(path: string, source: string): readonly Finding[] {
  if (!/\.test\.tsx?$/.test(path) || !source.includes('Date')) return [];
  const ts = tokens(source);
  const text = (i: number): string => ts[i]?.text ?? '';
  const pairs = new Map<number, number>();
  const stack: number[] = [];
  for (let i = 0; i < ts.length; i++) {
    if (['(', '[', '{'].includes(text(i))) stack.push(i);
    if ([')', ']', '}'].includes(text(i))) {
      const open = stack.pop();
      if (open !== undefined) {
        pairs.set(open, i);
        pairs.set(i, open);
      }
    }
  }
  const realClocks = new Set(['realClock']);
  for (let i = 0; i < ts.length; i++) {
    if (text(i) !== 'import' || text(i + 1) !== '{') continue;
    const end = pairs.get(i + 1) ?? i;
    for (let p = i + 2; p < end; p++) {
      if (text(p) === 'realClock' && text(p + 1) === 'as') realClocks.add(text(p + 2));
    }
  }
  for (let i = 0; i < ts.length; i++) {
    if (!realClocks.has(text(i)) || text(i + 1) !== '(' || text(i - 1) === 'function') continue;
    const end = pairs.get(i + 1) ?? i;
    const nextBlock = text(end + 1) === '{';
    const newline = /[\r\n]/.test(source.slice((ts[end]?.at ?? 0) + 1, ts[end + 1]?.at));
    if (!nextBlock || newline) return [];
  }
  const scopes: Map<string, Value>[] = [new Map()];
  const values = new Map<number, Value>();
  const lookup = (name: string): Value => {
    for (const scope of [...scopes].reverse()) {
      if (scope.has(name)) return scope.get(name);
    }
    return undefined;
  };
  const evaluate = (start: number, stop: number): Value => {
    // Bindings change during the scan, so only recursive ranges in this evaluation share a cache.
    const cache = new Map<string, Value>();
    const range = (begin: number, end: number): Value => {
      const key = `${begin}:${end}`;
      if (cache.has(key)) return cache.get(key);
      const value = expression(begin, end);
      cache.set(key, value);
      return value;
    };
    const expression = (begin: number, end: number): Value => {
      while (text(begin) === '(' && pairs.get(begin) === end - 1) {
        begin++;
        end--;
      }
      if (end - begin === 1) return values.has(begin) ? values.get(begin) : lookup(text(begin));
      if (
        end - begin === 5 &&
        ts
          .slice(begin, end)
          .map((t) => t.text)
          .join('') === 'Date.now()'
      ) {
        return 'instant';
      }
      for (let i = begin; i < end; i++) {
        if (text(i) === '+') {
          const left = range(begin, i);
          const right = range(i + 1, end);
          if (
            left === 'message' ||
            right === 'message' ||
            (text(begin) === 'string' && right === 'span') ||
            (left === 'span' && text(i + 1) === 'string')
          )
            return 'message';
        }
        if (text(i) === '-' && range(begin, i) === 'instant' && range(i + 1, end) === 'instant')
          return 'span';
        if (['(', '[', '{'].includes(text(i))) i = pairs.get(i) ?? i;
      }
      return undefined;
    };
    return range(start, stop);
  };
  const expressionEnd = (begin: number): number => {
    let i = begin;
    for (; i < ts.length; i++) {
      if ([';', ',', '}', ')'].includes(text(i))) break;
      // A newline ends a complete initializer unless the next token continues its expression.
      if (
        i > begin &&
        /[\r\n]/.test(source.slice((ts[i - 1]?.at ?? 0) + text(i - 1).length, ts[i]?.at)) &&
        /^(?:[\w$]+|\)|\])$/.test(text(i - 1)) &&
        /^(?:[\w$]+|\{|!)$/.test(text(i)) &&
        !['in', 'instanceof', 'as', 'satisfies'].includes(text(i))
      )
        break;
      if (['(', '[', '{'].includes(text(i))) i = pairs.get(i) ?? i;
    }
    return i;
  };
  const spans: { begin: number; end: number }[] = [];
  const messages: number[] = [];
  const arrowEnds: number[] = [];
  for (let i = 0; i < ts.length; i++) {
    while (arrowEnds.at(-1) === i) {
      scopes.pop();
      arrowEnds.pop();
    }
    if (text(i) === '=>' && text(i + 1) !== '{') {
      const scope = new Map<string, Value>();
      const close = i - 1;
      if (text(close) === ')') {
        const open = pairs.get(close) ?? close;
        for (let p = open + 1; p < close; p++) {
          if (/^[\w$]+$/.test(text(p)) && (p === open + 1 || text(p - 1) === ',')) {
            scope.set(text(p), undefined);
          }
        }
      } else if (/^[\w$]+$/.test(text(close))) scope.set(text(close), undefined);
      scopes.push(scope);
      arrowEnds.push(expressionEnd(i + 1));
    }
    if (text(i) === '{') {
      const scope = new Map<string, Value>();
      let close = i - 1;
      if (text(close) === '=>') close--;
      if (text(close) === ')') {
        const open = pairs.get(close) ?? close;
        const functionBody =
          text(i - 1) === '=>' ||
          text(open - 1) === 'function' ||
          text(open - 2) === 'function' ||
          (/^[\w$]+$/.test(text(open - 1)) &&
            !['if', 'while', 'for', 'switch', 'with', 'catch'].includes(text(open - 1)));
        for (let p = open + 1; functionBody && p < close; p++) {
          if (/^[\w$]+$/.test(text(p)) && (p === open + 1 || text(p - 1) === ',')) {
            scope.set(text(p), undefined);
          }
        }
      } else if (text(i - 1) === '=>' && /^[\w$]+$/.test(text(i - 2))) {
        scope.set(text(i - 2), undefined);
      }
      scopes.push(scope);
    }
    if (text(i) === '}') scopes.pop();
    const name = text(i);
    values.set(i, lookup(name));
    if (['const', 'let', 'var'].includes(text(i - 1))) {
      scopes.at(-1)?.set(name, undefined);
      let eq = i + 1;
      while (eq < ts.length && !['=', ';', ',', ')'].includes(text(eq))) eq++;
      if (text(eq) === '=') {
        scopes.at(-1)?.set(name, evaluate(eq + 1, expressionEnd(eq + 1)));
      }
    } else if (text(i + 1) === '=' && /^[\w$]+$/.test(name) && !['.', '?.'].includes(text(i - 1))) {
      for (const scope of [...scopes].reverse()) {
        if (scope.has(name)) {
          scope.set(name, evaluate(i + 2, expressionEnd(i + 2)));
          break;
        }
      }
    }
    if (values.get(i) === 'span') spans.push({ begin: i, end: i + 1 });
    if (values.get(i) === 'message') messages.push(i);
    if (name !== '-') continue;
    let begin = i - 1;
    if (text(begin) === ')') {
      begin = pairs.get(begin) ?? begin;
      if (text(begin - 1) === 'now' && text(begin - 2) === '.' && text(begin - 3) === 'Date') {
        begin -= 3;
      }
    }
    let end = i + 2;
    if (
      text(i + 1) === 'Date' &&
      text(i + 2) === '.' &&
      text(i + 3) === 'now' &&
      text(i + 4) === '('
    )
      end = (pairs.get(i + 4) ?? i + 4) + 1;
    if (text(i + 1) === '(') end = (pairs.get(i + 1) ?? i + 1) + 1;
    if (evaluate(begin, end) === 'span') spans.push({ begin, end });
  }
  const lines = new Set<number>();
  spans.sort((a, b) => a.begin - b.begin);
  const lowerBound = (list: readonly number[], target: number): number => {
    let low = 0;
    let high = list.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if ((list[mid] ?? Infinity) < target) low = mid + 1;
      else high = mid;
    }
    return low;
  };
  const spanStarts = spans.map((span) => span.begin);
  const spanIn = (begin: number, end: number): number | undefined => {
    for (let i = lowerBound(spanStarts, begin); i < spans.length; i++) {
      const span = spans[i];
      if (!span || span.begin >= end) break;
      if (span.end <= end) return span.begin;
    }
    return undefined;
  };
  for (const span of spans) {
    let end = span.end;
    while (text(end) === ')') end++;
    let begin = span.begin - 1;
    while (text(begin) === '(') begin--;
    if (['<', '<='].includes(text(end)) || ['>', '>='].includes(text(begin))) {
      lines.add(span.begin);
    }
  }
  for (let i = 0; i < ts.length; i++) {
    const open = i + 1;
    if (text(open) !== '(') continue;
    const end = pairs.get(open) ?? open;
    const errorConstructor = text(i - 1) === 'new' && /^(?:E|\w*Error)$/.test(text(i));
    const assertion = text(i) === 'expect';
    const unreachable =
      text(i) === 'unreachable' && text(i - 1) === '.' && text(i - 2) === 'expect';
    if (!errorConstructor && !assertion && !unreachable) continue;
    let message = open + 1;
    if (assertion) {
      message = end;
      let firstEnd = end;
      for (let p = open + 1; p < end; p++) {
        if (text(p) === ',') {
          firstEnd = p;
          message = p + 1;
          break;
        }
        if (['(', '[', '{'].includes(text(p))) p = pairs.get(p) ?? p;
      }
      if (text(end + 1) === '.' && /^toBeLessThan(?:OrEqual)?$/.test(text(end + 2))) {
        const span = spanIn(open + 1, firstEnd);
        if (span !== undefined) lines.add(span);
      }
    }
    const span = spanIn(message, end);
    if (span !== undefined) lines.add(span);
    const alias = messages[lowerBound(messages, message)];
    if (alias !== undefined && alias < end) lines.add(alias);
  }
  const lineStarts = [0];
  for (let i = 0; i < source.length; i++) if (source[i] === '\n') lineStarts.push(i + 1);
  const locations = new Set([...lines].map((i) => lowerBound(lineStarts, (ts[i]?.at ?? 0) + 1)));
  return [...locations].map((line) => ({
    code: 'X_TEST_FROZEN_CLOCK_SPAN',
    at: `${path}:${line}`,
    cause:
      'Date.now() measures test-controlled time under the preload, not wall-clock duration; advances can change this span, but real elapsed time cannot.',
    fix: 'performance.now() # use for time that really passes; for test-controlled time use advanceClock(ms) and assert an exact value instead',
  }));
}

export const frozenClockSpanFindings = async (root: string): Promise<readonly Finding[]> =>
  (await corpus(root, 'tests')).flatMap((file) => scanFrozenClockSpans(file.path, file.source));

export const frozenClockSpanResult = (findings: readonly Finding[]): ScriptResult => ({
  ok: findings.length === 0,
  script: 'test-frozen-clock-span',
  summary: `${findings.length} frozen-clock duration finding(s)`,
  findings,
});

if (import.meta.main) {
  const args = parseScriptArgs(Bun.argv.slice(2));
  report(frozenClockSpanResult(await frozenClockSpanFindings(repoRoot())), args.json);
}
