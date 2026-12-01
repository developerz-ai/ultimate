// Under `pipefail` a reader that exits after its first line (`head`) kills a writer still writing
// with SIGPIPE, and the step fails with 141 on whichever run the timing lands. This reads a step's
// shell for that pipe: quoted text and comments are not commands, a command substitution inside
// double quotes is, and a pipeline may continue on the next line after its `|` or a trailing `\`.

/** A `|` or `|&` (never `||`), then `head`, as a command. */
const INTO_HEAD = /(?<!\|)\|&?\s*head\b/;

/**
 * `script` with every quoted text and comment blanked to a space, and the code inside a `$( … )`
 * kept wherever it sits, a double-quoted string included. One pass, so linear in the script.
 */
export function shellCode(script: string): string {
  let out = '';
  // One entry per open `$(`: the quote state to return to when its `)` closes it.
  const outer: ('code' | 'double')[] = [];
  let depth = 0;
  let state: 'code' | 'single' | 'double' = 'code';
  for (let at = 0; at < script.length; at += 1) {
    const char = script.charAt(at);
    if (state === 'single') {
      if (char === "'") state = 'code';
      continue;
    }
    if (char === '\\') {
      if (state === 'code') out += script.slice(at, at + 2);
      at += 1;
      continue;
    }
    if (char === '$' && script.charAt(at + 1) === '(') {
      outer.push(state);
      depth = 0;
      state = 'code';
      out += '$(';
      at += 1;
      continue;
    }
    if (state === 'double') {
      if (char === '"') state = 'code';
      continue;
    }
    if (char === '(' && outer.length > 0) depth += 1;
    if (char === ')' && outer.length > 0) {
      if (depth === 0) {
        state = outer.pop() ?? 'code';
        out += ')';
        continue;
      }
      depth -= 1;
    }
    if (char === "'") state = 'single';
    else if (char === '"') state = 'double';
    else if (char === '#' && (at === 0 || /\s/.test(script.charAt(at - 1)))) {
      while (at + 1 < script.length && script.charAt(at + 1) !== '\n') at += 1;
    } else out += char;
    if (char === "'" || char === '"') out += ' ';
  }
  return out;
}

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
