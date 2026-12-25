// Single responsibility: read a tutorial page as the script it claims to be — each ```bash fence a
// step and each ```diff fence an edit of the file it names, in order, with what the page shows a
// command answering — and hold the answer to it. `tutorial-run.ts` executes; this file only reads.

const FENCE = /^\s*(```|~~~)\s*([\w-]*)/;
// The reason is required: a skipped step the page does not explain is a step nobody re-checks.
const NO_RUN = /^\s*<!--\s*no-run:\s*(\S[^>]*?)\s*-->\s*$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: an ANSI colour escape is ESC, literally.
const ANSI = /\u001b\[[0-9;]*m/g;
/** The page's own mark for a span that differs run to run: `…ms`, `…_add_todos`. */
export const VARIABLE = '…';

/** One `@@` hunk: the whole lines it expects in the file, and the lines it leaves there. */
export interface Hunk {
  readonly from: readonly string[];
  readonly to: readonly string[];
}

export interface TutorialEdit {
  /** The path after `+++ b/`; empty when the fence has no header, which nothing can apply. */
  readonly file: string;
  readonly hunks: readonly Hunk[];
}

export interface TutorialStep {
  readonly path: string;
  /** 1-based line of the opening fence. */
  readonly line: number;
  readonly command: string;
  /** The `<!-- no-run: why -->` reason above the fence, when the page skips it. */
  readonly skip: string | undefined;
  /** The summary lines of the text fence that follows, in order. Empty: only the exit code is held. */
  readonly expected: readonly string[];
  /** The `json` fence that follows: the command's whole output, not a summary of it. */
  readonly answer: string | undefined;
  /** A ```diff fence: the step edits a file and runs no command. */
  readonly edit: TutorialEdit | undefined;
}

/** The unindented `✓`/`✗` lines of an output, colour stripped: what a run says about itself. */
export const summaryLines = (output: string): readonly string[] =>
  output
    .replace(ANSI, '')
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.startsWith('✓') || line.startsWith('✗'));

/** A ```diff fence as the edit it shows. Hunks are split on `@@`; line numbers are not needed. */
export function readEdit(body: string): TutorialEdit {
  const [header = '', ...hunks] = `\n${body}`.split(/\n@@[^\n]*/);
  const side = (hunk: string, other: string): readonly string[] =>
    hunk
      .split('\n')
      .slice(1)
      .filter((line) => !line.startsWith(other))
      .map((line) => line.slice(1));
  return {
    file: /^\+\+\+ b\/(\S+)$/m.exec(header)?.[1] ?? '',
    hunks: hunks.map((hunk) => ({ from: side(hunk, '+'), to: side(hunk, '-') })),
  };
}

/**
 * `text` with every hunk applied, or the line that stops it. A hunk is whole lines found exactly
 * once: found nowhere, the page shows a file the reader does not have; found twice, it does not say
 * which one it means.
 */
export function applyEdit(
  text: string,
  edit: TutorialEdit,
): { readonly text: string } | { readonly stoppedAt: string } {
  let lines: readonly string[] = text.split('\n');
  for (const { from, to } of edit.hunks) {
    const held = lines;
    const found = held.flatMap((_, at) =>
      from.every((line, offset) => held[at + offset] === line) ? [at] : [],
    );
    const [at] = found;
    if (from.length === 0 || at === undefined || found.length > 1) {
      return { stoppedAt: from.find((line) => !held.includes(line)) ?? from[0] ?? '' };
    }
    lines = [...held.slice(0, at), ...to, ...held.slice(at + from.length)];
  }
  return { text: lines.join('\n') };
}

interface Fence {
  readonly line: number;
  readonly info: string;
  readonly body: string;
  readonly marker: string | undefined;
}

function fencesOf(text: string): readonly Fence[] {
  const fences: Fence[] = [];
  const lines = text.split('\n');
  let open: { line: number; info: string; marker: string | undefined; body: string[] } | undefined;
  let previous = '';
  lines.forEach((line, index) => {
    const fence = FENCE.exec(line);
    if (open !== undefined) {
      if (fence !== null && (fence[2] ?? '') === '') {
        fences.push({ ...open, body: open.body.join('\n') });
        open = undefined;
        // A marker belongs to the ONE fence below it, never to the next one down the page.
        previous = '';
      } else open.body.push(line);
      return;
    }
    if (fence !== null) {
      open = {
        line: index + 1,
        info: fence[2] ?? '',
        marker: NO_RUN.exec(previous)?.[1],
        body: [],
      };
      return;
    }
    if (line.trim() !== '') previous = line;
  });
  return fences;
}

/** Every bash and diff fence of one page, in page order. Pure over the text. */
export function tutorialSteps(path: string, text: string): readonly TutorialStep[] {
  const fences = fencesOf(text);
  return fences.flatMap((fence, index) => {
    if (fence.info !== 'bash' && fence.info !== 'diff') return [];
    const edit = fence.info === 'diff' ? readEdit(fence.body) : undefined;
    const next = edit === undefined ? fences[index + 1] : undefined;
    return [
      {
        path,
        line: fence.line,
        command: edit === undefined ? fence.body : `edit ${edit.file}`,
        skip: fence.marker,
        expected: next?.info === 'text' ? summaryLines(next.body) : [],
        answer: next?.info === 'json' ? next.body.trim() : undefined,
        edit,
      },
    ];
  });
}

/** The 1-based lines of fences naming no language: nothing runs one, whatever command it holds. */
export const unnamedFences = (text: string): readonly number[] =>
  fencesOf(text)
    .filter((fence) => fence.info === '')
    .map((fence) => fence.line);

const literal = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Whether one printed summary line is the page's line, `…` matching any span and nothing else. */
export function matchesSummary(expected: string, printed: readonly string[]): boolean {
  const pattern = new RegExp(`^${expected.split(VARIABLE).map(literal).join('.*?')}$`);
  return printed.some((line) => pattern.test(line));
}
