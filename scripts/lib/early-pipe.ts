// Under `pipefail` a reader that exits before the end (`head`, `grep -q`) kills a writer still
// writing with SIGPIPE, and the pipeline fails with 141 on whichever run the timing lands, the hit
// found or not. This reads shell for that pipe (`shell-code.ts` blanks what is no command), and a
// pipeline may continue on the next line after its `|` or a trailing `\`.

import { shellCode } from './shell-code';

/**
 * A `|` or `|&` (never `||`), then `head`, or a `grep` that stops at a hit (`-q`, `-m`). A variable
 * as the writer is no exception: `printf` writes it in pieces from about 4 kB on. The way out is a
 * reader that reads to the end (`sed -n 1p`), or no pipe: `grep -q x <<<"$out"`.
 */
const INTO_EARLY_READER =
  /(?<!\|)\|&?\s*(?:head\b|[ef]?grep\s+(?:-\S+\s+)*(?:-[A-Za-z]*[qm]|--(?:quiet|silent|max-count)))/;

/** Whether `script` pipes into a reader that stops early, anywhere it runs. */
export function pipesIntoEarlyReader(script: string): boolean {
  const code = shellCode(script)
    .replace(/\\\n/g, ' ')
    .replace(/\|&?[ \t]*\n/g, '| ');
  return INTO_EARLY_READER.test(code);
}

interface Step {
  readonly run?: unknown;
}

const runsOf = (steps: unknown): readonly string[] =>
  Array.isArray(steps)
    ? (steps as readonly Step[]).flatMap((step) =>
        typeof step?.run === 'string' ? [step.run] : [],
      )
    : [];

/** Every step's `run:` script: `jobs.*.steps[*]` of a workflow, `runs.steps[*]` of an action. */
export function runScripts(document: unknown): readonly string[] {
  const doc = (document ?? {}) as {
    readonly jobs?: Readonly<Record<string, { readonly steps?: unknown }>>;
    readonly runs?: { readonly steps?: unknown };
  };
  return [
    ...Object.values(doc.jobs ?? {}).flatMap((job) => runsOf(job?.steps)),
    ...runsOf(doc.runs?.steps),
  ];
}
