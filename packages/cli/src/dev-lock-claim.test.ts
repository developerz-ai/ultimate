// K14, deterministically: the claim's lock file must never be visible to another process without
// its contents. It was `openSync(path, 'wx')` and THEN a write; a racing preflight that read the
// file in between parsed an empty lock as stale, unlinked the live claim and took the slot — two
// `x dev` on one single-writer `.x/pgdata`. The window is two syscalls wide, so this observes it
// directly: every write the claim makes snapshots what a rival reading the lock path would see.

import { describe, expect, spyOn, test } from 'bun:test';
// why: Bun ships no temp-directory, directory-listing or recursive-remove primitive.
import * as fs from 'node:fs';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { UltimateError } from '@ultimat3/core';
import { type ClaimFiles, lockPath, parseLock, preflight } from './dev-lock';
import { PRESENCE_FILE, presenceHeld } from './dev-lock-presence';
import { flockBinding } from './heavy-flock';
import { turn } from './runtime-turns-fixture';

/** What a rival preflight reading `watched` would get at this instant. */
const rivalView = (watched: string): string =>
  fs.existsSync(watched) ? fs.readFileSync(watched, 'utf8') : '<absent>';

/**
 * The claim's own writes, made for real, each preceded by a snapshot of the lock path — handed to
 * `preflight` as its `files`, never by replacing `node:fs`: `mock.module` outlives this file and
 * every later file in the process imported the replacement (10 cli failures in one process).
 */
function watchingFiles(watched: string, linkFails?: string): { files: ClaimFiles; seen: string[] } {
  const seen: string[] = [];
  return {
    seen,
    files: {
      write: (path, text) => {
        seen.push(rivalView(watched));
        fs.writeFileSync(path, text);
      },
      link: (existing, path) => {
        seen.push(rivalView(watched));
        if (linkFails !== undefined) {
          // Input, not a verdict: the errno a filesystem without hard links answers.
          throw Object.assign(new Error(`${linkFails}: operation not permitted, link`), {
            code: linkFails,
          });
        }
        fs.linkSync(existing, path);
      },
    },
  };
}

describe('claim · the lock is never visible half-written', () => {
  test('a rival reading the lock path sees no file or a whole lock — never an empty one', async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'ultimate-dev-lock-claim-'));
    try {
      const watched = lockPath(dir);
      const { files, seen } = watchingFiles(watched);
      const claim = await preflight({
        stateDir: dir,
        port: 3000,
        hostname: 'localhost',
        portBound: () => false,
        files,
      });
      // The claim wrote something, or this proves nothing.
      expect(seen.length).toBeGreaterThan(0);
      for (const view of seen) {
        expect(view === '<absent>' || parseLock(view) !== null).toBe(true);
      }
      expect(parseLock(fs.readFileSync(watched, 'utf8'))?.pid).toBe(process.pid);
      // The lock and the file its holder has locked (`dev-lock-presence.ts`): no staging file.
      expect(fs.readdirSync(dir).sort()).toEqual(['dev.lock', 'dev.lock.held']);
      claim.release();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// A filesystem that refuses the hard link (exFAT, some SMB/FUSE mounts) is not a competing claim:
// only EEXIST is. Anything else escaped raw and reached the operator as X_CLI_UNEXPECTED.
describe('claim · a link the filesystem refuses is X_DEV_STATE_UNWRITABLE', () => {
  test('EPERM from linkSync names the state dir and the errno, and leaves nothing behind', async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'ultimate-dev-lock-link-'));
    try {
      const refusal = await preflight({
        stateDir: dir,
        port: 3000,
        hostname: 'localhost',
        portBound: () => false,
        files: watchingFiles(lockPath(dir), 'EPERM').files,
      }).then(
        () => expect.unreachable('a refused link must not answer a claim'),
        (error: unknown) => error,
      );
      expect(refusal).toBeInstanceOf(UltimateError);
      const coded = refusal as UltimateError;
      expect(coded.code).toBe('X_DEV_STATE_UNWRITABLE');
      expect(coded.cause).toContain(dir);
      expect(coded.cause).toContain('EPERM');
      expect(coded.fix).toContain(`ls -ld ${dir}`);
      // The staging file is removed even on this path, and the folder is held by nobody.
      expect(fs.readdirSync(dir)).toEqual(['dev.lock.held']);
      expect(await presenceHeld(dir)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// K14: the claim used to be `openSync(path, 'wx')` and THEN a write. Between the two a racing
// preflight read an empty file, parsed it as a stale lock, unlinked the live claim and took the
// slot itself — two `x dev` on one `.x/pgdata`. Real processes, released together off one barrier,
// because the window is between two syscalls and only separate processes can land inside it.
//
// No timers decide anything: each child's stdin is its barrier. It says `ready` on stdout, blocks
// until the parent writes `go`, claims, prints its verdict, then blocks until the parent closes its
// stdin — so no winner exits (and becomes, legitimately, a stale lock) while a peer still decides.
describe('claim · a folder another process had for a moment', () => {
  // A boot that found its port taken: it has the folder, and gives it back without a lock.
  test('is claimed once it is given back, and the claim has the folder', async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), 'ultimate-dev-lock-moment-'));
    const binding = await flockBinding();
    if (!binding.ok) expect.unreachable(binding.reason);
    const fd = fs.openSync(join(dir, PRESENCE_FILE), 'a');
    expect(binding.tryLock(fd)).toBe(true);
    // Given back after the claim stopped asking for the folder alone, and reads its lock instead.
    let waits = 0;
    const pause = spyOn(Bun, 'sleep').mockImplementation(async () => {
      waits += 1;
      if (waits === 30) fs.closeSync(fd);
      await turn();
    });
    try {
      const { lock, release } = await preflight({
        stateDir: dir,
        port: 3000,
        hostname: 'localhost',
        portBound: () => false,
      });
      expect(lock.pid).toBe(process.pid);
      expect(waits).toBe(30);
      expect(await presenceHeld(dir)).toBe(true);
      release();
      expect(await presenceHeld(dir)).toBe(false);
    } finally {
      pause.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // The wait ended with the folder in hand and no round left to claim the lock in.
  test.each(['no lock', 'the lock of a killed one'])(
    'given back in the last wait, with %s behind, it is claimed all the same',
    async (left) => {
      const dir = fs.mkdtempSync(join(tmpdir(), 'ultimate-dev-lock-last-'));
      const binding = await flockBinding();
      if (!binding.ok) expect.unreachable(binding.reason);
      const input = { stateDir: dir, port: 3000, hostname: 'localhost', portBound: () => false };
      const hold = (): number => {
        const fd = fs.openSync(join(dir, PRESENCE_FILE), 'a');
        expect(binding.tryLock(fd)).toBe(true);
        return fd;
      };
      let waits = 0;
      let onWait = (): void => {};
      const pause = spyOn(Bun, 'sleep').mockImplementation(async () => {
        waits += 1;
        onWait();
        await turn();
      });
      try {
        // Held throughout: how many waits there are before a claim gives up.
        const throughout = hold();
        await expect(preflight(input)).rejects.toBeUltimateError('X_DEV_ALREADY_RUNNING');
        fs.closeSync(throughout);
        const last = waits;
        waits = 0;
        const fd = hold();
        onWait = () => {
          if (waits !== last) return;
          if (left !== 'no lock') fs.writeFileSync(lockPath(dir), '{"pid":');
          fs.closeSync(fd);
        };
        const { lock, release } = await preflight(input);
        expect(lock.pid).toBe(process.pid);
        expect(parseLock(fs.readFileSync(lockPath(dir), 'utf8'))?.pid).toBe(process.pid);
        release();
      } finally {
        pause.mockRestore();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe('claim · racing claimers', () => {
  const CLAIMERS = 12;
  const ROUNDS = 2;

  const claimer = (dir: string): string => `
import { preflight } from ${JSON.stringify(join(import.meta.dir, 'dev-lock.ts'))};
const reader = Bun.stdin.stream().getReader();
const decoder = new TextDecoder();
let input = '';
const awaitLine = async (line: string): Promise<void> => {
  while (!input.split('\\n').includes(line)) {
    const { done, value } = await reader.read();
    // The parent went away before releasing this child: nothing left to decide.
    if (done) process.exit(2);
    input += decoder.decode(value, { stream: true });
  }
};
console.log('ready');
await awaitLine('go');
let verdict = 'won';
try {
  await preflight({ stateDir: ${JSON.stringify(dir)}, port: 3000, hostname: 'localhost', portBound: () => false });
} catch (error) {
  verdict = 'refused:' + String((error as { code?: unknown }).code) + ' ' + String((error as { message?: unknown }).message);
}
console.log(verdict);
// Alive while the others decide: the parent closes stdin only once every verdict is in.
while (!(await reader.read()).done) {}
`;

  /** Every line the child prints, as it prints them — `next()` resolves once a WHOLE line is in. */
  const lines = (stream: ReadableStream<Uint8Array>): (() => Promise<string>) => {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buffered = '';
    return async () => {
      while (!buffered.includes('\n')) {
        const { done, value } = await reader.read();
        if (done) return expect.unreachable(`child stdout closed mid-line: ${buffered}`);
        buffered += decoder.decode(value, { stream: true });
      }
      const at = buffered.indexOf('\n');
      const line = buffered.slice(0, at);
      buffered = buffered.slice(at + 1);
      return line.trim();
    };
  };

  // Odd rounds start over a STALE lock (a pid that cannot exist): every claimer then clears it,
  // and a clear that unlinked by path deleted a rival's fresh claim — two winners.
  test('exactly one of many simultaneous claimers wins, every round, stale lock or none', async () => {
    for (let round = 0; round < ROUNDS * 2; round += 1) {
      const dir = fs.mkdtempSync(join(tmpdir(), 'ultimate-dev-lock-race-'));
      const procs: Bun.Subprocess<'pipe', 'pipe', 'pipe'>[] = [];
      try {
        const script = join(dir, 'claim.ts');
        fs.writeFileSync(script, claimer(join(dir, '.x')));
        if (round % 2 === 1) {
          fs.mkdirSync(join(dir, '.x'));
          fs.writeFileSync(join(dir, '.x', 'dev.lock'), '{"pid":2147483646,"port":3000}\n');
        }
        for (let i = 0; i < CLAIMERS; i += 1) {
          procs.push(
            Bun.spawn([process.execPath, script], {
              stdin: 'pipe',
              stdout: 'pipe',
              stderr: 'pipe',
            }),
          );
        }
        const readers = procs.map((proc) => lines(proc.stdout));
        // Readiness barrier: every child is blocked on its stdin before any is released.
        expect(await Promise.all(readers.map((next) => next()))).toEqual(
          Array.from({ length: CLAIMERS }, () => 'ready'),
        );
        for (const proc of procs) {
          proc.stdin.write('go\n');
          proc.stdin.flush();
        }
        const verdicts = await Promise.all(readers.map((next) => next()));
        // Completion barrier: only now may a winner exit.
        for (const proc of procs) proc.stdin.end();
        expect(await Promise.all(procs.map((proc) => proc.exited))).toEqual(
          Array.from({ length: CLAIMERS }, () => 0),
        );
        expect(verdicts.filter((verdict) => verdict === 'won')).toHaveLength(1);
        // Listed, not counted: a stray verdict names its own code and message.
        expect(
          verdicts.filter((verdict) => verdict !== 'won' && !verdict.startsWith('refused:X_DEV_')),
        ).toEqual([]);
      } finally {
        for (const proc of procs) proc.kill();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  }, 60_000);
});
