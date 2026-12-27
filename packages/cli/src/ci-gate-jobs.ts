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

const stepsOf = (holder: Fields): readonly Fields[] =>
  (Array.isArray(holder['steps']) ? holder['steps'] : []).map(fields);

/** The `uses:` of a step that names a folder of the repository, as it is written there. */
const localUse = (step: Fields): string | undefined => {
  const uses = text(step['uses']);
  return uses.startsWith('./') ? uses : undefined;
};

/** Every local action the jobs of a workflow call. */
export const localUses = (workflow: unknown): readonly string[] =>
  Object.values(fields(fields(workflow)['jobs']))
    .flatMap((job) => stepsOf(fields(job)))
    .flatMap((step) => localUse(step) ?? []);

/** Whether a checkout is of the repository the workflow is in, which one may name as well. */
const isOwn = (checkout: Fields): boolean => {
  const { repository } = fields(checkout['with']);
  return (
    repository === undefined || /^\s*\$\{\{\s*github\.repository\s*\}\}\s*$/i.test(text(repository))
  );
};

/**
 * The steps of a composite action that run something; none for an action of any other kind. Each
 * starts in the workspace, whatever folder the step before it or the job that calls it names, and
 * keeps its own condition.
 */
export const actionSteps = (action: unknown): readonly Fields[] =>
  stepsOf(fields(fields(action)['runs']))
    .filter((step) => !off(step))
    .map((step) => ({
      run: step['run'],
      if: step['if'],
      'working-directory': step['working-directory'] ?? '.',
    }));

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

/** A checkout of a job, of any repository, and what the steps so far have fetched into it. */
interface Held {
  readonly checkout: Fields;
  readonly folder: string;
  fetched: boolean;
  /** A step fetches there that never runs. */
  dead: boolean;
}

/** Every job of `workflow`, a parsed file, whose `contract-diff` has nothing to compare with. */
export function shallowGateJobs(
  workflow: unknown,
  sources: GateSources,
): readonly ShallowGateJob[] {
  const file = fields(workflow);
  return Object.entries(fields(file['jobs'])).flatMap(([name, value]) => {
    const job = fields(value);
    if (off(job)) return [];
    const steps = stepsOf(job)
      .filter((step) => !off(step))
      .flatMap((step) => {
        const uses = localUse(step);
        // Under the condition of the step that calls it, beside its own.
        const own = uses === undefined ? undefined : (sources.action(uses) ?? []);
        return own?.map((one) => ({ ...one, caller: step['if'] })) ?? [step];
      });
    const starts = text(directory(job) ?? directory(file)) || '.';
    const at = (step: Fields): string => text(step['working-directory']) || starts;
    const read = commandReader(sources.scripts, (args) => comparesContract(args, job));
    const never = (step: Fields): boolean =>
      fields(job['strategy'])['matrix'] === undefined &&
      [step['if'], step['caller']].some((guard) => needsMatrix(text(guard)));
    // One pass, each step after those above it: what a checkout was given is asked of it, and not
    // of every step again for each gate.
    // By its folder: a checkout takes the place of the one there, and stands behind all others.
    const held = new Map<string, Held>();
    let latest: readonly Held[] | undefined;
    /** Notes a fetch in the checkout it stands in, or in all where the text does not say which. */
    const note = (step: Fields, ran: Ran, stands: Held | undefined): void => {
      if (!ran.git || !ran.fetches) return;
      const any = ran.moves || at(step).includes('$');
      for (const one of any ? held.values() : [stands]) {
        if (one !== undefined) one[never(step) ? 'dead' : 'fetched'] = true;
      }
    };
    /** What a gate that stands in this checkout has nothing to compare with, if anything. */
    const judged = ({ checkout, folder, fetched, dead }: Held): ShallowGateJob | undefined => {
      const depth = fetched || !isOwn(checkout) ? undefined : depthOf(checkout);
      if (depth === undefined || depth === 0) return undefined;
      const lacking = depth === 1 ? 'base' : lacks(file['on'], depth);
      if (lacking === undefined) return undefined;
      const credential = String(fields(checkout['with'])['persist-credentials']) === 'false';
      const named = inside(folder, starts) === '.' ? {} : { folder };
      return { job: name, depth, longer: lacking === 'start', ...named, credential, dead };
    };
    for (const step of steps) {
      if (text(step['uses']).startsWith('actions/checkout@') && !never(step)) {
        const folder = text(fields(step['with'])['path']) || '.';
        const place = posix.resolve('/', folder);
        held.delete(place);
        held.set(place, { checkout: step, folder, fetched: false, dead: false });
        latest = undefined;
      }
      const { all, gate } = read(text(step['run']));
      if (gate === undefined && !all.fetches) continue;
      // The last one above it that holds its folder: a later one lies over what was there.
      latest ??= [...held.values()].reverse();
      const stands = latest.find((one) => inside(one.folder, at(step)) !== undefined);
      // A gate that left its folder first runs in an app the text does not name.
      if (gate !== undefined && !gate.moves && !never(step) && stands !== undefined) {
        note(step, gate, stands);
        const found = inside(stands.folder, at(step)) === sources.app ? judged(stands) : undefined;
        // Each gate by its own checkout, and the job by the first that lacks something.
        if (found !== undefined) return [found];
      }
      note(step, all, stands);
    }
    return [];
  });
}
