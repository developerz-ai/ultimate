// The body a generator cannot know: `x g job reconcile` writes a key, a tenant and a schedule, and
// what reconciling IS is the author's; `x g action`'s write is no different. It used to be a comment or a read whose rows were dropped,
// which completed, passed every generated test and shipped as a job that did nothing. Now it
// throws, so the first run of a body nobody wrote is a dead letter, or a 501, naming the file.

import type { ExerciseEntry } from '../exercise-entry-edit';
import type { NameSet } from './naming';
import { LINE_WIDTH } from './wrap';

/** The import a body with this throw needs. */
export const UNWRITTEN_IMPORT = "import { NotImplementedError } from '@ultimat3/core';";

/** The throw, `what` named as its export and `file` app-root-relative: the path `fix:` opens. */
export const unwritten = (indent: string, what: NameSet, file: string): string => {
  const cause = `'${what.camel} has no body: x g declared it, its work is yours',`;
  // Biome breaks after a long key and never after a short one, so only `cause:` moves its string.
  const flat = `${indent}  cause: ${cause}`;
  return [
    `${indent}throw new NotImplementedError({`,
    flat.length <= LINE_WIDTH ? flat : `${indent}  cause:\n${indent}    ${cause}`,
    `${indent}  fix: 'edit ${file} — replace this throw with the work, then its test',`,
    `${indent}});`,
  ].join('\n');
};

/**
 * Its entry in `apps/web/exercise.ts`: `x exercise` proves what a handler does, and this one does
 * nothing yet, so a fresh slice would be red on it. The reason names the edit that retires the line.
 */
export const unwrittenExercise = (name: string): ExerciseEntry => ({
  name,
  value: "{\n  off: 'no body yet: delete this entry when you replace its NotImplementedError',\n}",
});

/**
 * The same, for an action whose entry already names who runs it: `off` on a line of its own, read
 * before the rest, so deleting that one line turns on the exercise the generator worked out.
 */
export const unwrittenEntry = (entry: ExerciseEntry): ExerciseEntry =>
  entry.value.includes('\n  off: ')
    ? entry
    : {
        ...entry,
        value: entry.value.replace(
          '{\n',
          () =>
            "{\n  off: 'no body yet: delete this line when you replace its NotImplementedError',\n",
        ),
      };

/** What a run of such a body answers, for the generated test that pins it. */
export const UNWRITTEN_RUN = `  // Loud until it is written: one attempt, a dead letter, and the file to edit in the error. With
  // the work, replace this test and delete the job's \`off\` entry in apps/web/exercise.ts.
  expect(trace.executions.map((run) => run.outcome)).toEqual(['dead-lettered']);
  expect(trace.executions[0]?.code).toBe('X_NOT_IMPLEMENTED');`;
