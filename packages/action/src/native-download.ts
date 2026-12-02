// `native: { download }` — a browser form post answered with a small text FILE instead of a 303:
// what a page offers to save something it shows once (recovery codes), with scripting off and no
// `data:` URL. Read by the HTTP projection alone, like the rest of `native`; every other surface
// answers the action's output as data.

import { contentDisposition } from '@ultimat3/http';
import { ActionDownloadInvalidError } from './errors-download';

/** The types a native download may answer: text a browser saves, never one it runs or renders. */
export const NATIVE_DOWNLOAD_TYPES = ['text/plain', 'text/csv', 'text/markdown'] as const;
export type NativeDownloadType = (typeof NATIVE_DOWNLOAD_TYPES)[number];

/** The most a native download's body may be, in UTF-8 bytes: 1 MiB, answered from memory. */
export const NATIVE_DOWNLOAD_MAX_BYTES = 1_048_576;

/** The longest saved name, in code points: the stem is cut to fit, the extension kept. */
const MAX_NAME_CHARS = 120;

/** The longest extension kept, in code points, its dot included: a longer tail is part of the stem. */
const MAX_EXTENSION_CHARS = 16;

/** What `download(output)` answers. `filename` is neutralised, never refused. */
export interface NativeDownload {
  /** The name a browser saves it under. Path separators, quotes and control characters become `_`. */
  readonly filename: string;
  readonly type: NativeDownloadType;
  /** The file's text, sent as UTF-8; at most `NATIVE_DOWNLOAD_MAX_BYTES` bytes. */
  readonly body: string;
}

/** The name a type is saved under when nothing of the asked one is left. */
const fallbackName = (type: NativeDownloadType): string =>
  type === 'text/csv' ? 'download.csv' : type === 'text/markdown' ? 'download.md' : 'download.txt';

const isDownloadType = (type: unknown): type is NativeDownloadType =>
  (NATIVE_DOWNLOAD_TYPES as readonly unknown[]).includes(type);

/** Whitespace, or a dot: what a saved name may not start or end with. */
const isEdge = (char: string): boolean => char === '.' || /^\s$/u.test(char);

/** `chars` without edge characters at either end: two index walks, linear whatever the input. */
function trimEdges(chars: readonly string[]): readonly string[] {
  let start = 0;
  let end = chars.length;
  while (start < end && isEdge(chars[start] ?? '')) start += 1;
  while (end > start && isEdge(chars[end - 1] ?? '')) end -= 1;
  return chars.slice(start, end);
}

/**
 * A name that is only a name: no directory (`/`, `\`), no quote, no control or format character
 * (CR/LF, a bidi override), no lone surrogate, no leading dot (a hidden file) and no trailing dot
 * or space (dropped by Windows). Past `MAX_NAME_CHARS` the stem is cut and an extension of at most
 * `MAX_EXTENSION_CHARS` (its dot included) kept. Nothing left, or only `_`, is `download.<ext>`.
 */
export function safeDownloadName(filename: string, type: NativeDownloadType): string {
  const chars = trimEdges([
    ...filename.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}/\\"'`;:*?<>|]/gu, '_'),
  ]);
  let kept = chars;
  if (chars.length > MAX_NAME_CHARS) {
    const dot = chars.lastIndexOf('.');
    const extension = dot > 0 && chars.length - dot <= MAX_EXTENSION_CHARS ? chars.slice(dot) : [];
    const stem = chars.slice(0, chars.length - extension.length);
    kept = trimEdges([...stem.slice(0, MAX_NAME_CHARS - extension.length), ...extension]);
  }
  return kept.every((char) => char === '_') ? fallbackName(type) : kept.join('');
}

/**
 * The file, answered once to this post: `200`, an attachment, `no-store` (what it holds was shown
 * once and belongs to one person), `nosniff` and a sandbox so the bytes are never run as a page.
 * An answer the framework will not send is `X_ACTION_DOWNLOAD_INVALID`: a defect of the app.
 */
export function downloadResponse(action: string, file: NativeDownload): Response {
  const answered: unknown = file;
  if (typeof answered !== 'object' || answered === null) {
    throw new ActionDownloadInvalidError(
      action,
      `answered ${answered === null ? 'null' : typeof answered}, not a file`,
    );
  }
  // Only the KIND of a refused value is named: the cause is logged, and the value is the app's.
  const type: unknown = Reflect.get(answered, 'type');
  if (!isDownloadType(type)) {
    throw new ActionDownloadInvalidError(
      action,
      `answered an unsupported type (${typeof type}), not one of ${NATIVE_DOWNLOAD_TYPES.join(', ')}`,
    );
  }
  const body: unknown = Reflect.get(answered, 'body');
  if (typeof body !== 'string') {
    throw new ActionDownloadInvalidError(action, `answered a body that is ${typeof body}`);
  }
  // Every UTF-16 unit is at least one UTF-8 byte: a string longer than the limit is refused
  // before it is encoded, so an oversized body costs no second copy of itself.
  const bytes =
    body.length > NATIVE_DOWNLOAD_MAX_BYTES ? undefined : new TextEncoder().encode(body);
  if (bytes === undefined || bytes.byteLength > NATIVE_DOWNLOAD_MAX_BYTES) {
    throw new ActionDownloadInvalidError(
      action,
      `answered a body over NATIVE_DOWNLOAD_MAX_BYTES (${NATIVE_DOWNLOAD_MAX_BYTES}) UTF-8 bytes`,
    );
  }
  const name: unknown = Reflect.get(answered, 'filename');
  const filename = safeDownloadName(typeof name === 'string' ? name : '', type);
  return new Response(bytes, {
    status: 200,
    headers: {
      'content-type': `${type}; charset=utf-8`,
      'content-length': String(bytes.byteLength),
      'content-disposition': contentDisposition(filename),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
      'referrer-policy': 'no-referrer',
    },
  });
}
