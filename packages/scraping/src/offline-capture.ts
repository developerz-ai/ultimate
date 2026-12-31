// What an offline driver answers for a picture and a PDF: deterministic bytes, one set per framing
// fact asked for, so a driver that dropped one fails a test on a machine with no Chrome.

import type { CaptureClip } from './capture-clip';
import type { ColorScheme } from './color-scheme';
import { pdfLayoutText } from './pdf-request';
import type { PdfOptions } from './target';

/** Deterministic bytes, so an artifact test asserts on a stable digest. Not a real PNG render. */
const FAKE_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * A capture answers DIFFERENT deterministic bytes for every framing fact that was set — one
 * picture per rectangle, one per colour preference. CI has no Chrome, so the offline drivers are
 * the only place a framing knob can be proved at all: a fake that answered the same eight bytes
 * whatever the rectangle would let a driver that silently drops the clip pass every test there is.
 *
 * The colour scheme joined that rule on 2026-08-26, and it is the same defect one axis over. `x
 * shot --island` photographed every state twice and delivered the second picture as a byte-for-
 * byte COPY of the first (issue #338), and no test could see it because this fake answered one
 * constant for both themes.
 *
 * Bytes with NO framing fact set are unchanged, and clip-only bytes are unchanged too — the notes
 * append in a fixed order, so every digest asserted before this existed still holds.
 */
export const framedPng = (
  clip: CaptureClip | undefined,
  scheme: ColorScheme | null,
): Uint8Array => {
  const notes =
    (clip === undefined
      ? ''
      : ` clip ${String(clip.x)},${String(clip.y)},${String(clip.width)},${String(clip.height)}`) +
    (scheme === null ? '' : ` scheme ${scheme}`);
  if (notes === '') return FAKE_PNG;
  const suffix = new TextEncoder().encode(notes);
  const out = new Uint8Array(FAKE_PNG.length + suffix.length);
  out.set(FAKE_PNG);
  out.set(suffix, FAKE_PNG.length);
  return out;
};
const FAKE_PDF = new TextEncoder().encode('%PDF-1.4 offline');

/**
 * The PDF rule `framedPng` keeps for pictures: different deterministic bytes per layout, so a
 * driver that dropped `format` or a margin fails a test instead of passing every one. No layout
 * asked for is the old constant, so every digest asserted before this existed still holds.
 */
export const laidOutPdf = (options: PdfOptions): Uint8Array => {
  // The framing is not layout: a PDF has no clip (refused upstream) and is always the document.
  const { fullPage: _fullPage, clip: _clip, ...layout } = options;
  const notes = pdfLayoutText(layout);
  return notes === '' ? FAKE_PDF : new TextEncoder().encode(`%PDF-1.4 offline ${notes}`);
};
