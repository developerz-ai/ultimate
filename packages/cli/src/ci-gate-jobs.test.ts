// How the reader of a workflow follows the app's own scripts: each is read once however often it is
// called, and what a script is handed goes where bun hands it. What it says of a whole workflow:
// `doctor-ci-checkout.test.ts`.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import { tempTree } from '@ultimat3/testing';
import { shallowGateJobs } from './ci-gate-jobs';
import { commandReader } from './ci-gate-scripts';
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
  ])('%s, as bun runs it', async (_what, verify, compares) => {
    const scripts = { verify, report: 'echo report' };
    expect(named(scripts, 'bun run verify --only lint')).toBe(compares);
    const spoken = verify.replace('x verify', 'echo gate');
    const manifest = { name: 'demo', scripts: { ...scripts, verify: spoken } };
    await Bun.write(join(tree.path, 'package.json'), JSON.stringify(manifest));
    const ran = await exec([process.execPath, 'run', '--silent', 'verify', '--only', 'lint'], {
      cwd: tree.path,
    });
    expect(ran.stdout.split('\n')).toContain(compares ? 'gate' : 'gate --only lint');
  });
});
