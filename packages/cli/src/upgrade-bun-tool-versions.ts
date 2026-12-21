// Single responsibility: the Bun floor over a `.tool-versions` file (asdf, mise), as a text edit of
// its `bun` line alone. Every other tool's line, a comment and a fallback after the first version
// stay the author's to the byte; a version spelled so no text edit can raise it is listed (#1814).

import type { BunEdit, BunFileEdit, BunManual } from './upgrade-bun-floor';

const BUN_LINE = /^(\s*bun\s+)(\S+)(.*)$/;
const VERSION = /^\d+\.\d+(?:\.\d+)?$/;
const EXACT = /^\d+\.\d+\.\d+$/;

/** Below the floor, read at the version's own precision: `1.5` floats, so it reaches `1.5.0`. */
const isBelow = (version: string, floor: string): boolean => {
  const held = version.split('.').map(Number);
  const wanted = floor.split('.').map(Number);
  for (let at = 0; at < held.length; at += 1) {
    const left = held[at] ?? 0;
    const right = wanted[at] ?? 0;
    if (left !== right) return left < right;
  }
  return false;
};

/** `.tool-versions`' `bun` line raised to `floor`; `latest`, `ref:` and `path:` name no version. */
export function editToolVersions(path: string, source: string, floor: string): BunFileEdit {
  const edited: BunEdit[] = [];
  const manual: BunManual[] = [];
  // Split on `\n` alone, with a CRLF line's `\r` lifted off for the `$` anchor and put back.
  const lines = source.split('\n').map((raw, index) => {
    const cr = raw.endsWith('\r') ? '\r' : '';
    const line = cr === '' ? raw : raw.slice(0, -1);
    const match = BUN_LINE.exec(line);
    if (match === null) return raw;
    const [, head = '', value = '', tail = ''] = match;
    if (!VERSION.test(value) || !isBelow(value, floor)) return raw;
    if (!EXACT.test(value)) {
      manual.push({
        path,
        line: index + 1,
        text: line.trim(),
        why: `this spelling cannot be raised by a text edit: set it to Bun ${floor} or above`,
      });
      return raw;
    }
    edited.push({ path, site: '.tool-versions', from: value, to: floor });
    return `${head}${floor}${tail}${cr}`;
  });
  return { text: lines.join('\n'), edited, manual };
}
