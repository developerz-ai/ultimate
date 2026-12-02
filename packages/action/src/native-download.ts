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

/** The longest saved name, in code points, before its extension is kept and the stem cut. */
const MAX_NAME_CHARS = 120;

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

/**
 * A name that is only a name: no directory (`/`, `\`), no quote, no control or format character
 * (CR/LF, a bidi override), no lone surrogate, no leading dot (a hidden file) and no trailing dot
 * or space (dropped by Windows). Nothing left is `download.<ext>` for the type.
 */
export function safeDownloadName(filename: string, type: NativeDownloadType): string {
  const cleaned = filename
    .replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}/\\"'`;:*?<>|]/gu, '_')
    .replace(/^[\s.]+|[\s.]+$/gu, '');
  const chars = [...cleaned];
  if (chars.length > MAX_NAME_CHARS) {
    const dot = cleaned.lastIndexOf('.');
    const ext = dot > 0 ? [...cleaned.slice(dot)].slice(0, 16) : [];
    return [...chars.slice(0, MAX_NAME_CHARS - ext.length), ...ext].join('');
  }
  return cleaned === '' || /^_+$/u.test(cleaned) ? fallbackName(type) : cleaned;
}

/**
 * The file, answered once to this post: `200`, an attachment, `no-store` (what it holds was shown
 * once and belongs to one person), `nosniff` and a sandbox so the bytes are never run as a page.
 * An answer the framework will not send is `X_ACTION_DOWNLOAD_INVALID`: a defect of the app.
 */
export function downloadResponse(action: string, file: NativeDownload): Response {
  const type: unknown = file.type;
  if (!isDownloadType(type)) {
    throw new ActionDownloadInvalidError(
      action,
      `answered type ${JSON.stringify(type)}, not one of ${NATIVE_DOWNLOAD_TYPES.join(', ')}`,
    );
  }
  const body: unknown = file.body;
  if (typeof body !== 'string') {
    throw new ActionDownloadInvalidError(action, `answered a body that is ${typeof body}`);
  }
  const bytes = new TextEncoder().encode(body);
  if (bytes.byteLength > NATIVE_DOWNLOAD_MAX_BYTES) {
    throw new ActionDownloadInvalidError(
      action,
      `answered ${bytes.byteLength} bytes, over NATIVE_DOWNLOAD_MAX_BYTES (${NATIVE_DOWNLOAD_MAX_BYTES})`,
    );
  }
  const name: unknown = file.filename;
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
