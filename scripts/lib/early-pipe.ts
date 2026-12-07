// Under `pipefail` a reader that exits after its first line (`head`) kills a writer still writing
// with SIGPIPE, and the step fails with 141 on whichever run the timing lands. This reads a step's
// shell for that pipe (`shell-code.ts` blanks what is no command), and a pipeline may continue on
// the next line after its `|` or a trailing `\`.

import { shellCode } from './shell-code';

/** A `|` or `|&` (never `||`), then `head`, as a command. */
const INTO_HEAD = /(?<!\|)\|&?\s*head\b/;

/** Whether `script` pipes into `head` anywhere it runs. */
export function pipesIntoHead(script: string): boolean {
  const code = shellCode(script)
    .replace(/\\\n/g, ' ')
    .replace(/\|&?[ \t]*\n/g, '| ');
  return INTO_HEAD.test(code);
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
