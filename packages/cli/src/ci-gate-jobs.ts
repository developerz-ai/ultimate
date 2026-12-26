// The jobs of a GitHub workflow that run the gate's `contract-diff` in one app, and how far back the
// checkout each runs in reaches. Read off the file alone and pure: whatever it cannot tell from the
// text (an expression, an action of someone else's) is answered as nothing to say.

// why: Bun exposes no path normaliser, and a workflow's paths are POSIX on every host.
import { posix } from 'node:path';

/** What one job leaves `contract-diff` to compare with. Only the jobs that leave it nothing. */
export interface ShallowGateJob {
  readonly job: string;
  /** How many commits its checkout holds. */
  readonly depth: number;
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
  /** What a local action (`./.github/actions/setup`) runs, or undefined when there is none. */
  readonly action: (uses: string) => string | undefined;
}

type Fields = Readonly<Record<string, unknown>>;

const fields = (value: unknown): Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Fields) : {};
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** The steps of a composite action as one shell text; empty for an action of any other kind. */
export const actionRuns = (action: unknown): string => {
  const { steps } = fields(fields(action)['runs']);
  return (Array.isArray(steps) ? steps : []).map((step) => text(fields(step)['run'])).join('\n');
};

/** What a line prints is no command, unless a command in it writes that. */
const PRINTS =
  /(^|[\n;&|({]|\b(?:then|do|else)\s)\s*(?:echo|printf)\s(?:'[^']*'|"(?:\\.|[^"\\])*"|[^\n;&|'"])*/g;

/** Shell text as commands: continued lines joined, comments and printed text out. */
const shell = (run: string): string =>
  run
    .replace(/\\\r?\n/g, ' ')
    .replace(/(^|\s)#[^\n]*/g, '$1')
    .replace(PRINTS, (all, head: string) => (/\$\(|`/.test(all) ? all : head));

/** `x verify`, however the binary is reached, and what it is handed up to the next command. */
const GATE = /(?:^|[\s;&|("'/])(?:x|@ultimat3\/cli)\s+(?:--\s+)?verify(?![\w-])([^\n;&|]*)/g;
const SCRIPT = /(^|[\s;&|("'])bun\s+(?:run\s+)?([\w:.-]+)/g;

/** `run` in the order it runs, each of the app's own scripts written out where it is called. */
const commandsOf = (
  run: string,
  scripts: Readonly<Record<string, string>>,
  seen: readonly string[] = [],
): string =>
  shell(run).replace(SCRIPT, (all, head: string, name: string) =>
    Object.hasOwn(scripts, name) && !seen.includes(name)
      ? `${head}${commandsOf(scripts[name] ?? '', scripts, [...seen, name])}`
      : all,
  );

/** Whether a gate run with these arguments reaches `contract-diff`. */
function comparesContract(args: string, job: Fields): boolean {
  if (/^\s*(?:--\s+)?(?:plan|merge)\b/.test(args)) return false;
  const only = /--only[=\s]+["']?([^\s"']+)/.exec(args)?.[1];
  if (only === undefined) return true;
  if (!only.includes('$')) return only.split(',').includes('contract-diff');
  // A list a matrix hands over: written out in the job, it says; computed by another job, it may.
  const { matrix } = fields(job['strategy']);
  return typeof matrix !== 'object' || JSON.stringify(job).includes('contract-diff');
}

/**
 * A `git fetch`, a pull, or the base named by hand. The two words may stand apart: `x new`'s own
 * step calls git through a function of its own (`authed fetch`).
 */
const FETCHES = /(?:^|\s)(?:fetch|pull)(?=\s|$)|\bupdate-ref\s/;
const fetching = (run: string): boolean => /\bgit\b/.test(run) && FETCHES.test(run);
/** A line that names a folder of its own, which may be any. */
const MOVES = /(?:^|[\s;&|(])cd\s|\s-C\s|--git-dir\b|\bGIT_DIR=/;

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
    .split('||')
    .every((way) => way.split('&&').some((term) => FALSE.test(term.trim())));

/** A step or a job that is switched off in so many words. */
const off = (holder: Fields): boolean =>
  /^\s*(?:false|\$\{\{\s*false\s*\}\})\s*$/.test(String(holder['if']));

const directory = (holder: Fields): unknown =>
  fields(fields(holder['defaults'])['run'])['working-directory'];

/** Commits the checkout holds: 0 is all of them, undefined a depth only the run knows. */
const depthOf = (checkout: Fields): number | undefined => {
  const depth = fields(checkout['with'])['fetch-depth'] ?? 1;
  return /^\d+$/.test(String(depth)) ? Number(depth) : undefined;
};

const PULLS = ['pull_request', 'pull_request_target'];
const gatesPulls = (on: unknown): boolean => {
  const events = typeof on === 'string' ? [on] : Array.isArray(on) ? on : Object.keys(fields(on));
  return PULLS.some((event) => events.includes(event));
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
      .filter((step) => !off(step));
    const starts = text(directory(job) ?? directory(file)) || '.';
    const at = (step: Fields): string => text(step['working-directory']) || starts;
    const commands = (step: Fields): string => commandsOf(text(step['run']), sources.scripts);
    const path = (checkout: Fields): string => text(fields(checkout['with'])['path']) || '.';
    /** The checkout a step stands in: the last one above it, of this repository, that holds it. */
    const under = (step: Fields, index: number): number =>
      steps.findLastIndex(
        (one, above) =>
          above < index &&
          text(one['uses']).startsWith('actions/checkout@') &&
          fields(one['with'])['repository'] === undefined &&
          inside(path(one), at(step)) !== undefined,
      );
    /** Where in a step's commands its first gate starts; -1 is nowhere. */
    const starting = (step: Fields): number =>
      [...commands(step).matchAll(GATE)].find(([, args = '']) => comparesContract(args, job))
        ?.index ?? -1;
    const gate = steps.findIndex((step, index) => {
      const own = steps[under(step, index)];
      return (
        own !== undefined && inside(path(own), at(step)) === sources.app && starting(step) !== -1
      );
    });
    const from = under(steps[gate] ?? {}, gate);
    const checkout = steps[from];
    if (gate === -1 || checkout === undefined) return [];
    const depth = depthOf(checkout);
    // Two commits hold the one before a push. A pull request's base has no name in any depth.
    if (depth === undefined || depth === 0 || (depth > 1 && !gatesPulls(file['on']))) return [];
    const folder = path(checkout);
    /** Whether a step fetches in that checkout before the gate starts. In doubt it does. */
    const brings = (step: Fields): boolean => {
      const uses = text(step['uses']);
      if (uses.startsWith('./')) return fetching(shell(sources.action(uses) ?? ''));
      const run = commands(step).slice(0, step === steps[gate] ? starting(step) : undefined);
      const stands = at(step).includes('$') || inside(folder, at(step)) !== undefined;
      return fetching(run) && (stands || MOVES.test(run));
    };
    const brought = steps.slice(from + 1, gate + 1).filter(brings);
    const never = (step: Fields): boolean =>
      fields(job['strategy'])['matrix'] === undefined && needsMatrix(text(step['if']));
    if (brought.some((step) => !never(step))) return [];
    const kept = fields(checkout['with'])['persist-credentials'];
    const credential = String(kept) === 'false';
    const named = inside(folder, starts) === '.' ? {} : { folder };
    return [{ job: name, depth, ...named, credential, dead: brought.length > 0 }];
  });
}
