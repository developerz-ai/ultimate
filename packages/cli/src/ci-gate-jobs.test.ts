// How the reader of a workflow follows the app's own scripts: each is read once however often it is
// called, and what a script is handed goes where bun hands it. What it says of a whole workflow:
// `doctor-ci-checkout.test.ts`.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import { tempTree } from '@ultimat3/testing';
import { shallowGateJobs } from './ci-gate-jobs';
import { commandReader } from './ci-gate-scripts';
import { expression } from './doctor-ci-checkout-fixture';
import { exec } from './exec';

type Scripts = Readonly<Record<string, string>>;

/** Whether a job of one commit that runs `run` is named: it compares the contract, and fetches nothing. */
const named = (scripts: Scripts, run: string): boolean => {
  const steps = [{ uses: 'actions/checkout@v5' }, { run }];
  const sources = { scripts, app: '.', action: () => undefined };
  return shallowGateJobs({ on: 'push', jobs: { gate: { steps } } }, sources).length === 1;
};

describe('ci-gate-jobs · the scripts of an app', () => {
  test('each is read once, where every one calls the next twice', () => {
    const last = 12;
    const all: Record<string, string> = { [`s${String(last)}`]: 'x verify' };
    for (let at = 0; at < last; at += 1) {
      all[`s${String(at)}`] = `bun run s${String(at + 1)} && bun run s${String(at + 1)}`;
    }
    const read: string[] = [];
    const scripts = new Proxy(all, {
      get: (target, name: string) => {
        read.push(name);
        return target[name];
      },
    });
    expect(named(scripts, 'bun run s0')).toBe(true);
    expect(read.toSorted()).toEqual(Object.keys(all).toSorted());
  });

  test('a second call is judged by what it is handed, though the script was read already', () => {
    const scripts = { gate: 'bun run verify', verify: 'x verify', base: 'git fetch origin main' };
    expect(named(scripts, 'bun run gate --only lint')).toBe(false);
    expect(named(scripts, 'bun run gate --only lint && bun run gate')).toBe(true);
    expect(named(scripts, 'bun run gate --only lint; bun run base; bun run gate')).toBe(false);
    expect(named(scripts, 'bun run gate --only lint; bun run gate; bun run base')).toBe(true);
  });

  test('scripts that call each other end', () => {
    expect(named({ a: 'bun run b', b: 'bun run a; x verify' }, 'bun run a')).toBe(true);
    expect(named({ a: 'bun run a' }, 'bun run a')).toBe(false);
  });

  test('a line is read once, however many gates are named in it', () => {
    let handed = 0;
    const read = commandReader({}, (args) => {
      handed += args.length;
      return false;
    });
    const line = `sh -c ${'"x verify" '.repeat(500)}`;
    expect(read(line).gate).toBeUndefined();
    expect(handed).toBeLessThan(line.length);
  });

  // The same bytes and the same gates, on one line and on a line each. Read once, they cost the same;
  // with what is behind each gate read again from there, the one line costs some fifty times more.
  test('a long line costs what its text costs, not the rest of it for each gate', () => {
    const quickest = (text: string): number =>
      Math.min(
        ...Array.from({ length: 3 }, () => {
          const start = Bun.nanoseconds();
          commandReader({}, () => false)(text);
          return Bun.nanoseconds() - start;
        }),
      );
    const [spread, joined] = ['\n', ' '].map((between) =>
      quickest(`"x verify"${between}`.repeat(16_000)),
    );
    expect((joined ?? 0) / (spread ?? 1)).toBeLessThan(10);
  });

  test('a separator inside quotes, or behind a backslash, is none', () => {
    for (const folder of ["'apps/a;b'", '"a|b"', "'a #b'", 'a\\;b', '"a\\"; b"', "'a\nb'"]) {
      expect(named({}, `x verify --cwd ${folder} --only lint`)).toBe(false);
      expect(named({}, `x verify --cwd ${folder}; x verify --only lint`)).toBe(true);
    }
    // A line that goes on is one line, with nothing between its halves.
    expect(named({}, 'x \\\n  verify --only \\\r\n  contract-diff')).toBe(true);
    // Commands in quotes are commands, and an apostrophe in a comment opens nothing.
    expect(named({}, 'sh -c "x verify; x test --only lint"')).toBe(true);
    expect(named({}, "# don't\nx verify --only lint; x test # isn't")).toBe(false);
  });

  test('a script behind a script is judged by its own arguments, and a fetch may end its command', () => {
    const scripts = { queued: 'bun scripts/queue.ts', verify: 'x verify' };
    expect(named(scripts, 'bun run queued bun run verify --only lint')).toBe(false);
    expect(named(scripts, 'bun run queued bun run verify')).toBe(true);
    expect(named(scripts, 'git fetch; bun run verify')).toBe(false);
  });

  test('two words of one fetch, in two scripts', () => {
    const scripts = { base: 'git config a b && bun run get', get: 'authed fetch origin' };
    expect(named(scripts, 'bun run base && x verify')).toBe(false);
  });
});

test('ci-gate-jobs · a job without a gate costs its steps, not each of them above every other', () => {
  const reads = (setups: number): number => {
    let count = 0;
    const checkout = {
      uses: 'actions/checkout@v5',
      get with() {
        count += 1;
        return {};
      },
    };
    const steps = [checkout, { uses: './setup' }];
    const action = () => Array.from({ length: setups }, () => ({ run: 'bun install' }));
    const jobs = { build: { steps } };
    expect(shallowGateJobs({ on: 'push', jobs }, { scripts: {}, app: '.', action })).toEqual([]);
    return count;
  };
  expect(reads(200)).toBe(reads(2));
});

describe('ci-gate-jobs · a fetch of tags alone', () => {
  test.each([
    ['a tag by its ref', 'git fetch origin refs/tags/v1', true],
    ['or by the word', 'git fetch origin tag v1', true],
    ['every tag, one commit deep', "git fetch --depth=1 origin '+refs/tags/*:refs/tags/*'", true],
    ['two of them', 'git fetch -q --no-tags origin refs/tags/v1 refs/tags/v2', true],
    // It asks for the branches the checkout is set up with as well.
    ['but not --tags, which names none', 'git fetch --tags origin', false],
    ['nor one that deepens', 'git fetch --unshallow origin refs/tags/v1', false],
    ['a tag stored as one', 'git fetch origin refs/tags/v1:refs/tags/v2', true],
    ['or nowhere, which is the same as no colon', 'git fetch origin refs/tags/v1:', true],
    ['in quotes as well', 'git fetch origin \'refs/tags/v1:\' "refs/tags/v2:"', true],
    [
      'and not one stored as a branch by its bare name',
      'git fetch origin refs/tags/v1:main',
      false,
    ],
    ['nor one stored as the base', 'git fetch origin refs/tags/v1:refs/remotes/origin/main', false],
    ['nor in quotes', "git fetch origin 'refs/tags/v1:refs/remotes/origin/main'", false],
    ['nor one with a branch beside it', 'git fetch origin refs/tags/v1 main', false],
    ['nor one before a fetch', 'git fetch origin tag v1; git fetch origin main', false],
  ])('brings no base: %s', (_what, fetch, lacks) => {
    expect(named({}, `${fetch}\nbunx x verify`)).toBe(lacks);
  });

  // Each nearly is one, 40,000 characters long: a millisecond or two, and seconds for a rule that
  // tries every way to split them.
  test.each([
    ['options', '', '-q ', 'origin x'],
    ['blanks', '', ' ', '!'],
    ['tags', 'origin ', 'tag v1 ', 'main'],
    ['one ref', 'origin ', 'refs/tags/', ' main'],
    ['fetches', '', 'origin tag fetch ', 'x'],
  ])('a long line of %s is read in one go', (_what, start, unit, end) => {
    const line = `git fetch ${start}${unit.repeat(40_000 / unit.length)}${end}`;
    const took = Array.from({ length: 3 }, () => {
      const began = Bun.nanoseconds();
      expect(named({}, `${line}\nbunx x verify`)).toBe(false);
      return (Bun.nanoseconds() - began) / 1e6;
    });
    expect(Math.min(...took)).toBeLessThan(200);
  });
});

describe('ci-gate-jobs · the checkout a gate is judged by', () => {
  const sources = { scripts: {}, app: '.', action: () => undefined };
  const jobOf = (...steps: readonly Record<string, unknown>[]) =>
    shallowGateJobs({ on: 'push', jobs: { gate: { steps } } }, sources);
  const checkout = (input: Record<string, unknown> = {}) => ({
    uses: 'actions/checkout@v5',
    with: input,
  });
  const whole = checkout({ 'fetch-depth': 0 });
  const gate = { run: 'bunx x verify' };

  test('is its own: a second gate over one commit is named, though the first had all', () => {
    expect(jobOf(whole, gate, checkout(), gate)).toHaveLength(1);
    // One warning for the job, however many of its gates lack the base.
    expect(jobOf(checkout(), gate, checkout(), gate)).toHaveLength(1);
    expect(jobOf(whole, gate, gate)).toEqual([]);
    expect(jobOf(whole, gate, checkout(), { run: 'git fetch origin main' }, gate)).toEqual([]);
  });

  test('holds this repository, also where a workflow names it', () => {
    const named = (repository: string) => jobOf(checkout({ repository }), gate);
    for (const own of ['github.repository', ' GITHUB.repository ']) {
      expect(named(expression(own)), own).toHaveLength(1);
    }
    for (const other of ['acme/tools', `${expression('github.repository_owner')}/tools`]) {
      expect(named(other), other).toEqual([]);
    }
  });

  test('gets no base from a fetch in a checkout below it, whosever that is', () => {
    const fetch = (folder: string, run = 'git fetch origin main') => ({
      run,
      'working-directory': folder,
    });
    for (const repository of ['acme/tools', expression('github.repository')]) {
      const tools = checkout({ repository, path: 'tools' });
      expect(jobOf(checkout(), tools, fetch('tools'), gate), repository).toHaveLength(1);
      expect(jobOf(checkout(), tools, fetch('tools/bin'), gate), repository).toHaveLength(1);
      // A folder of its own is in it, before there is another checkout there and beside one.
      expect(jobOf(checkout(), fetch('tools'), tools, gate), repository).toEqual([]);
      expect(jobOf(checkout(), tools, fetch('apps'), gate), repository).toEqual([]);
      // Where the text does not say the folder, it may be this one.
      const [any, up] = [expression('inputs.at'), 'cd .. && git fetch origin main'];
      expect(jobOf(checkout(), tools, fetch(any), gate), repository).toEqual([]);
      expect(jobOf(checkout(), tools, fetch('tools', up), gate), repository).toEqual([]);
    }
    // And a gate in the checkout of another repository runs none of this one's apps.
    const other = checkout({ repository: 'acme/tools' });
    expect(jobOf(checkout(), other, gate)).toEqual([]);
  });

  test('is asked once what was fetched into it, however many gates run there', () => {
    const reads = (gates: number): number => {
      let count = 0;
      const fetch = {
        run: 'git fetch origin main',
        get 'working-directory'() {
          count += 1;
          return '.';
        },
      };
      expect(jobOf(checkout(), fetch, ...Array.from({ length: gates }, () => gate))).toEqual([]);
      return count;
    };
    expect(reads(200)).toBe(reads(2));
  });
});

describe('ci-gate-jobs · what a script is handed', () => {
  const tree = tempTree('x-ci-gate-jobs-');
  afterAll(() => tree.dispose());

  // `x verify && bun run report` called with `--only lint` runs every step: the report is handed it.
  test.each([
    ['its last command takes it', 'bun run report && x verify', false],
    ['a gate before the last command does not', 'x verify && bun run report', true],
    ['nor one before a line that is printed', 'x verify && echo report', true],
    ['nor one above it', 'x verify\necho report', true],
    ['nor one before a comment, which swallows it', 'x verify # every step', true],
    ['a separator in single quotes ends no command', "x verify --cwd 'a|b'", false],
    ['nor does one in double quotes', 'x verify --cwd "a;b #c"', false],
  ])('%s, as bun runs it', async (_what, verify, compares) => {
    const scripts = { verify, report: 'echo report' };
    expect(named(scripts, 'bun run verify --only lint')).toBe(compares);
    const spoken = verify.replace('x verify', 'echo gate');
    const manifest = { name: 'demo', scripts: { ...scripts, verify: spoken } };
    await Bun.write(join(tree.path, 'package.json'), JSON.stringify(manifest));
    const ran = await exec([process.execPath, 'run', '--silent', 'verify', '--only', 'lint'], {
      cwd: tree.path,
    });
    const gate = ran.stdout.split('\n').find((line) => line.startsWith('gate'));
    expect(gate?.endsWith(' --only lint')).toBe(!compares);
  });
});
