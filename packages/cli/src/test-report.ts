// The report files a caller of `x test` asks `bun test` for after `--`. Each process writes its own over
// the one before it, and a run is as many processes as its passes and batches: the last one's was all
// that was left. So what every process wrote is kept, and the file holds the whole run's.

// why: Bun's `stat` follows a link, and a report written to `/dev/stdout` is no file to read back.
import { lstat } from 'node:fs/promises';
// why: Bun ships no path API.
import { resolve } from 'node:path';
import type { Runner } from './exec';

/** One file asked for, and what several processes' texts of it are together; nothing where that is not known. */
interface Report {
  readonly path: string;
  readonly join: (parts: readonly string[]) => string | undefined;
}

/** `--name value` and `--name=value`, the last one given: as Bun reads it. */
function lastValue(passthrough: readonly string[], name: string): string | undefined {
  const at = passthrough.findLastIndex((arg) => arg === name || arg.startsWith(`${name}=`));
  const given = passthrough[at];
  return given === name ? passthrough[at + 1] : given?.slice(name.length + 1);
}

const ROOT = /<testsuites\b([^>]*)>([\s\S]*)<\/testsuites>/;
/** What a junit root counts: of several, the sum. */
const COUNTED = / (tests|assertions|failures|skipped|time)="([\d.]+)"/g;

/** The suites of every report under the first one's root, whose counts are those of all. */
export function joinJunit(parts: readonly string[]): string | undefined {
  const roots = parts.map((part) => ROOT.exec(part));
  const [head] = parts;
  const first = roots[0];
  if (head === undefined || first === undefined || first === null || roots.includes(null)) {
    return undefined;
  }
  const sums = new Map<string, number>();
  for (const root of roots) {
    for (const [, name = '', value] of root?.[1]?.matchAll(COUNTED) ?? []) {
      sums.set(name, (sums.get(name) ?? 0) + Number(value));
    }
  }
  const counts = (first[1] ?? '').replace(
    COUNTED,
    (_all, name: string) => ` ${name}="${String(Number((sums.get(name) ?? 0).toFixed(9)))}"`,
  );
  const suites = roots.map((root) => (root?.[2] ?? '').replace(/^\n+|\s+$/g, ''));
  const declared = head.slice(0, first.index);
  return `${declared}<testsuites${counts}>\n${suites.filter((one) => one !== '').join('\n')}\n</testsuites>\n`;
}

function reportsOf(root: string, passthrough: readonly string[]): readonly Report[] {
  const junit = lastValue(passthrough, '--reporter-outfile');
  const covered = passthrough.includes('--coverage');
  return [
    ...(junit === undefined ? [] : [{ path: resolve(root, junit), join: joinJunit }]),
    // One after another is a whole of its own: a source may have a record of each run that loaded it.
    ...(covered
      ? [
          {
            path: resolve(
              root,
              lastValue(passthrough, '--coverage-dir') ?? 'coverage',
              'lcov.info',
            ),
            join: (parts: readonly string[]) => parts.join(''),
          },
        ]
      : []),
  ];
}

/** What is in the file and when it was written, or nothing where there is none to read. */
async function heldAt(
  path: string,
): Promise<{ readonly text: string; readonly at: bigint } | undefined> {
  try {
    const stat = await lstat(path, { bigint: true });
    return stat.isFile() ? { text: await Bun.file(path).text(), at: stat.mtimeNs } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `runner`, one process after another, with each report `passthrough` asks for holding what all of them
 * wrote so far. One that died before its report adds nothing, and a run of one process is left as it is.
 */
export function withWholeReports(
  runner: Runner,
  root: string,
  passthrough: readonly string[],
): Runner {
  const reports = reportsOf(root, passthrough).map((report) => ({
    ...report,
    parts: [] as string[],
  }));
  if (reports.length === 0) return runner;
  return async (command, options) => {
    const before = await Promise.all(reports.map(({ path }) => heldAt(path)));
    const result = await runner(command, options);
    for (const [at, { path, join, parts }] of reports.entries()) {
      const written = await heldAt(path);
      const held = before[at];
      // By both: coverage of the same lines is the same text, and a clock may tick slower than this.
      if (written === undefined || (written.text === held?.text && written.at === held.at))
        continue;
      parts.push(written.text);
      const whole = parts.length === 1 ? undefined : join(parts);
      if (whole !== undefined) await Bun.write(path, whole);
    }
    return result;
  };
}
