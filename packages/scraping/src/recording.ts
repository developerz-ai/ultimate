// What an offline driver replays: one page, as data. The same shape whether it was written by
// hand for `fakeBrowser()` or read off disk by `fixtureBrowser()`, so a test that outgrows an
// inline fixture moves to a directory without a single edit to the run body.

import type { StandardSchemaV1 } from '@ultimat3/schema';
import { parse, t } from '@ultimat3/schema';
import type { DialogType } from './dialogs';

/** A dialog the recorded page opens. Nothing offline runs a script, so its answer changes no page. */
export interface DialogRecording {
  readonly type: DialogType;
  readonly message: string;
  /** The click target that raises it, as a selector or `#id`. Absent: raised as the page loads. */
  readonly on?: string | undefined;
}

export interface PageRecording {
  readonly url: string;
  readonly html: string;
  /**
   * `expression -> JSON`. `evaluate()` answers `unknown` on every driver, so a recording holds
   * the JSON text and the target parses it — an expression with no entry is an UNRECORDED
   * request and throws, exactly like an unrecorded navigation.
   */
  readonly evaluate?: Readonly<Record<string, string>> | undefined;
  /** `<iframe>` name or `src` -> that frame's HTML. */
  readonly frames?: Readonly<Record<string, string>> | undefined;
  /** Click-target selector -> the file that click produces, as `filename:contents`. */
  readonly downloads?: Readonly<Record<string, string>> | undefined;
  /**
   * Click-target selector -> the page that click opens in a tab of its own (`page.popup()`), which
   * is recorded like any other: the click loads it, and fails when it is not there. An
   * `<a target="_blank">` needs no entry.
   */
  readonly popups?: Readonly<Record<string, string>> | undefined;
  /** The dialogs this page opens, for `page.dialogs()` to list. */
  readonly dialogs?: readonly DialogRecording[] | undefined;
  /** ISO 8601. Absent means "no age", and `fixtureBrowser({ maxAge })` cannot judge it. */
  readonly recordedAt?: string | undefined;
}

/**
 * `.min(0)` where empty is a real recorded answer, `t.string` where it could not be — this
 * package's own idiom, spelled with its reason at `cdp-target.ts` and `cdp-snapshot.ts`.
 *
 * `html` and a `frames` entry are the empty ones: a blank document and an empty iframe are both
 * what real sites serve, and refusing them made `fixtureBrowser()` throw `X_VALIDATION_FAILED` on
 * a recording `fakeBrowser()` replayed happily — the two offline drivers disagreeing about the
 * same file, which is the one thing a shared format exists to prevent.
 *
 * `url`, an `evaluate` entry and a `downloads` entry stay non-empty, each for a reason: there is
 * nothing to key a recording by without a URL, an `evaluate` value is JSON TEXT and `''` is not
 * JSON (`htmlTarget` would throw a bare `SyntaxError` at read time instead), and a download is
 * `filename:contents`.
 */
const recordedText = t.string.min(0);

export const pageRecordingSchema: StandardSchemaV1<unknown, PageRecording> = t.object({
  url: t.string,
  html: recordedText,
  evaluate: t.optional(t.record(t.string)),
  frames: t.optional(t.record(recordedText)),
  downloads: t.optional(t.record(t.string)),
  popups: t.optional(t.record(t.string)),
  dialogs: t.optional(
    t.array(
      t.object({
        type: t.enum(['alert', 'confirm', 'prompt', 'beforeunload']),
        message: recordedText,
        on: t.optional(t.string),
      }),
    ),
  ),
  recordedAt: t.optional(t.string),
}) as unknown as StandardSchemaV1<unknown, PageRecording>;

/** On-disk JSON is `unknown` and is PARSED, never cast — a fixture is somebody's edited file. */
export const parseRecording = (raw: unknown): PageRecording => parse(pageRecordingSchema, raw);

/**
 * The HTTP leg's half of the SAME fixture directory. One format covers both transports, because a
 * hybrid scrape — browser login, session handoff, HTTP bulk fetch — is only testable if the whole
 * run replays from one place. Split them across two mechanisms and the hybrid path, which is where
 * the real code lives, becomes the untestable path.
 */
export interface HttpRecording {
  readonly url: string;
  readonly method: string;
  readonly status: number;
  readonly body: string;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly recordedAt?: string | undefined;
}

/**
 * `body` and a header value are the empty ones. A 204 has no body BY DEFINITION — refusing it
 * meant the one status a `POST /like` answers could not be recorded at all — and a site sending
 * `x-trace:` with nothing after it is a header it sent.
 */
export const httpRecordingSchema: StandardSchemaV1<unknown, HttpRecording> = t.object({
  url: t.string,
  method: t.string,
  status: t.number,
  body: recordedText,
  headers: t.optional(t.record(recordedText)),
  recordedAt: t.optional(t.string),
}) as unknown as StandardSchemaV1<unknown, HttpRecording>;

export const parseHttpRecording = (raw: unknown): HttpRecording => parse(httpRecordingSchema, raw);

/** `report.csv:a,b,c` -> the two halves. A value with no colon is all contents, no name. */
export function splitDownload(value: string): { filename: string; contents: string } {
  const colon = value.indexOf(':');
  if (colon === -1) return { filename: 'download', contents: value };
  return { filename: value.slice(0, colon), contents: value.slice(colon + 1) };
}
