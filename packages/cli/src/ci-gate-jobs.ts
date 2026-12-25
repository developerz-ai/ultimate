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
  /** Text of a local action (`./.github/actions/setup`), or undefined when there is none. */
  readonly action: (uses: string) => string | undefined;
}

type Fields = Readonly<Record<string, unknown>>;

const fields = (value: unknown): Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Fields) : {};
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** Shell text as commands: continued lines joined, comments out. */
const shell = (run: string): string => run.replace(/\\\r?\n/g, ' ').replace(/(^|\s)#[^\n]*/g, '$1');

/** `x verify`, however the binary is reached, and what it is handed up to the next command. */
const GATE = /(?:^|[\s;&|("'/])(?:x|@ultimat3\/cli)\s+(?:--\s+)?verify(?![\w-])([^\n;&|]*)/g;
const SCRIPT = /(?:^|[\s;&|("'])bun\s+(?:run\s+)?([\w:.-]+)([^\n;&|]*)/g;

/** The arguments of every gate `run` starts, through the app's own scripts. */
function gateRuns(
  run: string,
  scripts: Readonly<Record<string, string>>,
  seen: readonly string[] = [],
): readonly string[] {
  const commands = shell(run);
  const direct = [...commands.matchAll(GATE)].map(([, args = '']) => args);
  const named = [...commands.matchAll(SCRIPT)].flatMap(([, name = '', args = '']) =>
    Object.hasOwn(scripts, name) && !seen.includes(name)
      ? gateRuns(scripts[name] ?? '', scripts, [...seen, name]).map((own) => `${own} ${args}`)
      : [],
  );
  return [...direct, ...named];
}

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

/** A `git fetch`, a pull, or the base named by hand: all this can ask of a shell line. */
const FETCHES = /(?:^|\s)(?:fetch|pull)(?=\s|$)|\bupdate-ref\s/;
const fetches = (step: Fields, sources: GateSources): boolean => {
  const uses = text(step['uses']);
  const run = uses.startsWith('./') ? sources.action(uses) : text(step['run']);
  return run !== undefined && /\bgit\b/.test(run) && FETCHES.test(shell(run));
};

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
    const steps = (Array.isArray(job['steps']) ? job['steps'] : []).map(fields);
    const gate = steps.findIndex((step) => {
      const at = step['working-directory'] ?? directory(job) ?? directory(file) ?? '.';
      return (
        posix.normalize(text(at)).replace(/\/$/, '') === sources.app &&
        gateRuns(text(step['run']), sources.scripts).some((args) => comparesContract(args, job))
      );
    });
    const before = steps.slice(0, gate + 1);
    const checkout = before.findLast(
      (step) =>
        text(step['uses']).startsWith('actions/checkout@') &&
        fields(step['with'])['repository'] === undefined,
    );
    if (gate === -1 || checkout === undefined) return [];
    const depth = depthOf(checkout);
    // Two commits hold the one before a push. A pull request's base has no name in any depth.
    if (depth === undefined || depth === 0 || (depth > 1 && !gatesPulls(file['on']))) return [];
    const fetching = before.filter((step) => fetches(step, sources));
    const never = (step: Fields): boolean =>
      /\bmatrix\./.test(text(step['if'])) && fields(job['strategy'])['matrix'] === undefined;
    if (fetching.some((step) => !never(step))) return [];
    const kept = fields(checkout['with'])['persist-credentials'];
    return [{ job: name, depth, credential: String(kept) === 'false', dead: fetching.length > 0 }];
  });
}
