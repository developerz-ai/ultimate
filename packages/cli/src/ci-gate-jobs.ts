// The jobs of a GitHub workflow that run the gate's `contract-diff` in one app, and how far back the
// checkout each runs in reaches. Read off the file alone and pure: whatever it cannot tell from the
// text (an expression, an action of someone else's) is answered as nothing to say.

// why: Bun exposes no path normaliser, and a workflow's paths are POSIX on every host.
import { posix } from 'node:path';
import type { Ran } from './ci-gate-scripts';
import { commandReader } from './ci-gate-scripts';

/** What one job leaves `contract-diff` to compare with. Only the jobs that leave it nothing. */
export interface ShallowGateJob {
  readonly job: string;
  /** How many commits its checkout holds. */
  readonly depth: number;
  /** They hold the start of a short push, and what is missing is that of a longer one. */
  readonly longer: boolean;
  /** The checkout's folder in the workspace. Absent: a step that names none stands there. */
  readonly folder?: string;
  /** The checkout keeps no credential, so a later fetch brings its own. */
  readonly credential: boolean;
  /** The job has the step that fetches the base, under a matrix it does not have. */
  readonly dead: boolean;
}

export interface GateSources {
  /** The app's `package.json` scripts, by name. */
  readonly scripts: Readonly<Record<string, string>>;
  /** The app's directory, from the repository's root: `.` for the root itself. */
  readonly app: string;
  /** The steps of a local action (`./.github/actions/setup`), or undefined when there is none. */
  readonly action: (uses: string) => readonly Fields[] | undefined;
}

export type Fields = Readonly<Record<string, unknown>>;

const fields = (value: unknown): Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Fields) : {};
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** A step or a job that is switched off in so many words. */
const off = (holder: Fields): boolean =>
  /^\s*(?:false|\$\{\{\s*false\s*\}\})\s*$/.test(String(holder['if']));

/**
 * The steps of a composite action that run something; none for an action of any other kind. Each
 * starts in the workspace, whatever folder the step before it or the job that calls it names, and
 * keeps its own condition.
 */
export const actionSteps = (action: unknown): readonly Fields[] => {
  const { steps } = fields(fields(action)['runs']);
  return (Array.isArray(steps) ? steps : [])
    .map(fields)
    .filter((step) => !off(step))
    .map((step) => ({
      run: step['run'],
      if: step['if'],
      'working-directory': step['working-directory'] ?? '.',
    }));
};

/** Whether a gate run with these arguments reaches `contract-diff`. */
function comparesContract(args: string, job: Fields): boolean {
  // What the caller of an action hands it is not in its text.
  if (/^\s*(?:--\s+)?(?:plan|merge)\b|\binputs\./.test(args)) return false;
  const only = /--only[=\s]+["']?([^\s"']+)/.exec(args)?.[1];
  if (only === undefined) return true;
  if (!only.includes('$')) return only.split(',').includes('contract-diff');
  // A list a matrix hands over: written out in the job, it says; computed by another job, it may.
  const { matrix } = fields(job['strategy']);
  return typeof matrix !== 'object' || JSON.stringify(job).includes('contract-diff');
}

/** Where `at` is inside the folder `root`, both from the workspace; undefined when it is not. */
const inside = (root: string, at: string): string | undefined => {
  const path = posix.relative(root, at);
  return path === '..' || path.startsWith('../') ? undefined : path || '.';
};

const VALUE = 'matrix\\.[\\w.-]+';
const WORD = "'[a-z_][^']*'";
/** What is false without a matrix, whose every value is then empty. */
const FALSE = new RegExp(
  `^(?:${VALUE}|(?:contains|startsWith|endsWith)\\(\\s*${VALUE}\\s*,\\s*${WORD}\\s*\\)|${VALUE}\\s*==\\s*${WORD})$`,
  'i',
);
/** Whether an `if:` cannot hold in a job without a matrix: each way through it needs a value. */
const needsMatrix = (condition: string): boolean =>
  condition
    .replace(/^\s*\$\{\{([\s\S]*)\}\}\s*$/, '$1')
    // In a text these are no operators.
    .replace(/'[^']*'/g, (quoted) => quoted.replace(/[&|]/g, '_'))
    .split('||')
    .every((way) => way.split('&&').some((term) => FALSE.test(term.trim())));

const directory = (holder: Fields): unknown =>
  fields(fields(holder['defaults'])['run'])['working-directory'];

/** Commits the checkout holds: 0 is all of them, undefined a depth only the run knows. */
const depthOf = (checkout: Fields): number | undefined => {
  const depth = fields(checkout['with'])['fetch-depth'] ?? 1;
  return /^\d+$/.test(String(depth)) ? Number(depth) : undefined;
};

/** How far back the line the doctor prints reaches: a checkout this deep has as much. */
const REACH = 100;

/** Whether a checkout of `depth` commits, not one and not all, lacks what a run of `on` compares with. */
const lacks = (on: unknown, depth: number): 'base' | 'start' | undefined => {
  const events = typeof on === 'string' ? [on] : Array.isArray(on) ? on : Object.keys(fields(on));
  // A pull request's base has no name in any depth.
  if (events.includes('pull_request') || events.includes('pull_request_target')) return 'base';
  // Two commits hold the one before a push, and before a tag. A push of several started further back.
  const push = fields(fields(on)['push']);
  // A filter of tags alone, of either kind, is a workflow that no push to a branch starts.
  const tags = 'tags' in push || 'tags-ignore' in push;
  const branches = !tags || 'branches' in push || 'branches-ignore' in push;
  const several = events.includes('push') && branches;
  return several && depth < REACH ? 'start' : undefined;
};

/** Every job of `workflow`, a parsed file, whose `contract-diff` has nothing to compare with. */
export function shallowGateJobs(
  workflow: unknown,
  sources: GateSources,
): readonly ShallowGateJob[] {
  const file = fields(workflow);
  return Object.entries(fields(file['jobs'])).flatMap(([name, value]) => {
    const job = fields(value);
    if (off(job)) return [];
    const steps = (Array.isArray(job['steps']) ? job['steps'] : [])
      .map(fields)
      .filter((step) => !off(step))
      .flatMap((step) => {
        const uses = text(step['uses']);
        // Under the condition of the step that calls it, beside its own.
        const own = uses.startsWith('./') ? (sources.action(uses) ?? []) : undefined;
        return own?.map((one) => ({ ...one, caller: step['if'] })) ?? [step];
      });
    const starts = text(directory(job) ?? directory(file)) || '.';
    const at = (step: Fields): string => text(step['working-directory']) || starts;
    const read = commandReader(sources.scripts, (args) => comparesContract(args, job));
    const runs = steps.map((step) => read(text(step['run'])));
    const path = (checkout: Fields): string => text(fields(checkout['with'])['path']) || '.';
    const never = (step: Fields): boolean =>
      fields(job['strategy'])['matrix'] === undefined &&
      [step['if'], step['caller']].some((guard) => needsMatrix(text(guard)));
    /** The checkout a step stands in: the last one above it that runs, of this repository, that holds it. */
    const under = (step: Fields, index: number): number =>
      steps.findLastIndex(
        (one, above) =>
          above < index &&
          text(one['uses']).startsWith('actions/checkout@') &&
          !never(one) &&
          fields(one['with'])['repository'] === undefined &&
          inside(path(one), at(step)) !== undefined,
      );
    const gate = steps.findIndex((step, index) => {
      const before = runs[index]?.gate;
      // One that left its folder first runs in an app the text does not name.
      if (before === undefined || before.moves || never(step)) return false;
      const own = steps[under(step, index)];
      return own !== undefined && inside(path(own), at(step)) === sources.app;
    });
    const from = under(steps[gate] ?? {}, gate);
    const checkout = steps[from];
    if (gate === -1 || checkout === undefined) return [];
    const depth = depthOf(checkout);
    if (depth === undefined || depth === 0) return [];
    const lacking = depth === 1 ? 'base' : lacks(file['on'], depth);
    if (lacking === undefined) return [];
    const folder = path(checkout);
    /** Whether a step fetches in that checkout before the gate starts. In doubt it does. */
    const brings = (step: Fields, ran: Ran | undefined): boolean => {
      if (ran === undefined || !ran.git || !ran.fetches) return false;
      const stands = at(step).includes('$') || inside(folder, at(step)) !== undefined;
      return stands || ran.moves;
    };
    const brought = steps.filter(
      (step, index) =>
        index > from &&
        index <= gate &&
        brings(step, index === gate ? runs[index]?.gate : runs[index]?.all),
    );
    if (brought.some((step) => !never(step))) return [];
    const kept = fields(checkout['with'])['persist-credentials'];
    const credential = String(kept) === 'false';
    const named = inside(folder, starts) === '.' ? {} : { folder };
    const longer = lacking === 'start';
    return [{ job: name, depth, longer, ...named, credential, dead: brought.length > 0 }];
  });
}
