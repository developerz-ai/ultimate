// Private Bun coordinator evidence: test-line output can precede a worker's FileDone.

// why: Bun has no private temp-directory or bounded regular-file read primitive.
import { closeSync, constants, fstatSync, mkdtempSync, openSync, readSync, rmSync } from 'node:fs';
// why: Bun has no platform temp-root lookup.
import { tmpdir } from 'node:os';
// why: Bun has no path join primitive.
import { join } from 'node:path';
import { isBunTest } from './verify-failed-runs';

export const isParallelTest = (command: readonly string[]): boolean =>
  isBunTest(command) &&
  command.some((arg) => arg === '--parallel' || arg.startsWith('--parallel='));

export type ReportFile = { readonly path: string } & (
  | { readonly status: 'finished'; readonly verdict: 'passed' | 'failed' | 'skipped' }
  | { readonly status: 'interrupted' | 'never_started' | 'unknown' }
  | { readonly status: 'crashed' }
);

export interface TimeoutReport {
  readonly command: readonly string[];
  read(): readonly ReportFile[] | undefined;
  dispose(): void;
}

const MAX_REPORT_BYTES = 16 * 1024 * 1024;

export function prepareTimeoutReport(command: readonly string[]): TimeoutReport | undefined {
  // Coverage or a caller supplying a reporter owns its own report and its flags.
  if (command.some((arg) => /^--reporter(?:-outfile)?(?:=|$)/.test(arg))) return undefined;
  try {
    const dir = mkdtempSync(join(tmpdir(), 'ultimate-verify-junit-'));
    const path = join(dir, 'report.xml');
    return {
      command: [...command, '--reporter=junit', `--reporter-outfile=${path}`],
      read: () => readReport(path),
      dispose: () => {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch {
          // Evidence is best effort; its private directory is never published.
        }
      },
    };
  } catch {
    return undefined;
  }
}

function readReport(path: string): readonly ReportFile[] | undefined {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_REPORT_BYTES) return undefined;
      const bytes = new Uint8Array(stat.size);
      let at = 0;
      while (at < bytes.length) {
        const size = readSync(fd, bytes, at, bytes.length - at, null);
        if (size === 0) return undefined;
        at += size;
      }
      return decodeReport(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

const ENTITIES = new Map([
  ['&quot;', '"'],
  ['&apos;', "'"],
  ['&lt;', '<'],
  ['&gt;', '>'],
  ['&amp;', '&'],
]);
const decodeEntities = (value: string): string =>
  value.replace(/&\w+;/g, (one) => ENTITIES.get(one) ?? one);

// Bun emits only double-quoted attributes and balanced element tags, without DTDs. Parse the
// entire document before using any suite: a file cut off in the middle is not an attestation.
const TOKEN =
  /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\/[\w-]+\s*>|<[\w-]+(?:\s+[\w-]+="(?:[^"<&]|&(?:quot|apos|lt|gt|amp);)*")*\s*\/?>|[^<]+/gy;
const HEADER = /^<\?xml version="1\.0" encoding="UTF-8"\?>\s*/;
const TEXT_TAG = new Set(['failure', 'error', 'system-out', 'system-err']);
const ATTRIBUTE_NAME = /\s([\w-]+)="[^"]*"/g;
const attribute = (tag: string, name: string): string | undefined => {
  const value = new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
  return value === undefined ? undefined : decodeEntities(value);
};

function decodeReport(xml: string): readonly ReportFile[] | undefined {
  const header = HEADER.exec(xml);
  if (header === null) return undefined;
  const stack: { tag: string; text: string }[] = [];
  const files: ReportFile[] = [];
  let rootClosed = false;
  let suite: string | undefined;
  let synthetic: Synthetic | undefined;
  let cases = 0;
  const token = new RegExp(TOKEN.source, TOKEN.flags);
  for (let at = header[0].length; at < xml.length; at = token.lastIndex) {
    token.lastIndex = at;
    const text = token.exec(xml)?.[0];
    if (text === undefined) return undefined;
    if (text.startsWith('<!--')) continue;
    if (!text.startsWith('<') || text.startsWith('<![CDATA[')) {
      if (text.trim() !== '' && !TEXT_TAG.has(stack.at(-1)?.tag ?? '')) return undefined;
      continue;
    }
    const tag = /^<\/?([\w-]+)/.exec(text)?.[1];
    if (tag === undefined) return undefined;
    const closed = text.startsWith('</');
    const attributes = [...text.matchAll(ATTRIBUTE_NAME)].map((match) => match[1]);
    if (new Set(attributes).size !== attributes.length) return undefined;
    if (closed) {
      if (stack.pop()?.tag !== tag) return undefined;
    } else if (stack.length === 0) {
      if (rootClosed || tag !== 'testsuites' || attribute(text, 'name') !== 'bun test') {
        return undefined;
      }
    } else if (stack.length === 1) {
      if (tag !== 'testsuite') return undefined;
      suite = text;
      synthetic = undefined;
      cases = 0;
    } else if (tag === 'testcase') {
      cases += 1;
    } else if (tag === 'failure' || tag === 'error') {
      const parent = stack.at(-1);
      if (parent?.tag === 'testcase') synthetic = reservedCase(parent.text, text) ?? synthetic;
    }
    if (!closed && !text.endsWith('/>')) stack.push({ tag, text });
    if (stack.length === 1 && tag === 'testsuite' && suite !== undefined) {
      const file = suiteFile(suite, cases, synthetic);
      if (file === undefined) return undefined;
      files.push(file);
      suite = undefined;
    }
    if (stack.length === 0) rootClosed = true;
  }
  return rootClosed && stack.length === 0 ? files : undefined;
}

type Synthetic = 'interrupted' | 'never_started' | 'crashed';

function reservedCase(testcase: string, diagnostic: string): Synthetic | undefined {
  // Normal cases carry source locations; Bun's manufactured records do not.
  if (attribute(testcase, 'line') !== undefined) return undefined;
  const name = attribute(testcase, 'name');
  const message = attribute(diagnostic, 'message');
  if (name === '(interrupted)' && message === 'interrupted while still running')
    return 'interrupted';
  if (name === '(aborted)' && message === 'interrupted before it started') return 'never_started';
  if (
    name === '(worker crashed)' &&
    message === 'worker process crashed before reporting results'
  ) {
    return 'crashed';
  }
  return undefined;
}

function suiteFile(
  tag: string,
  cases: number,
  synthetic: Synthetic | undefined,
): ReportFile | undefined {
  const path = attribute(tag, 'file') ?? attribute(tag, 'name');
  const tests = attribute(tag, 'tests');
  const failures = attribute(tag, 'failures');
  const skipped = attribute(tag, 'skipped') ?? '0';
  const errors = attribute(tag, 'errors') ?? '0';
  if (!path || tests === undefined || failures === undefined) return undefined;
  if (![tests, failures, skipped, errors].every((value) => /^\d+$/.test(value))) return undefined;
  const count = Number(tests);
  const red = Number(failures) + Number(errors);
  if (count !== cases || red + Number(skipped) > count) return undefined;
  if (synthetic !== undefined) return { path, status: synthetic };
  if (red > 0) return { path, status: 'finished', verdict: 'failed' };
  if (count === 0) return { path, status: 'unknown' };
  const verdict = Number(skipped) === count ? 'skipped' : 'passed';
  return { path, status: 'finished', verdict };
}
