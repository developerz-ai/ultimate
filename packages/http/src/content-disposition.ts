// The one `content-disposition` writer: a quoted ASCII `filename` beside the exact RFC 8187
// `filename*` (RFC 6266). Every route that names a file a browser saves — a download query, an
// action's native download — builds its header here, so the two cannot quote differently.

/** RFC 8187 `attr-char` leaves these to `pct-encoded`; `encodeURIComponent` does not. */
const NOT_ATTR_CHAR = /['()*]/g;

/**
 * `attachment; filename="run_1.mp4"; filename*=UTF-8''run%E2%80%931.mp4` — the quoted name ASCII
 * with every other character `_` (a quote or a backslash would end it), the starred one exact.
 * The caller owns what the name may say: a lone UTF-16 surrogate makes `encodeURIComponent` throw.
 */
export function contentDisposition(
  filename: string,
  disposition: 'attachment' | 'inline' = 'attachment',
): string {
  const ascii = filename.replace(/[^\u0020-\u007e]|["\\]/g, '_');
  const exact = encodeURIComponent(filename).replace(
    NOT_ATTR_CHAR,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${exact}`;
}
