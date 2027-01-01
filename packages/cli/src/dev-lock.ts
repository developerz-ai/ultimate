// `x dev`'s preflight: the two ways a second one fails, refused before anything boots.
//
// Both were reachable in 5.0.1 and both reported the wrong thing.
//
// A PORT already bound surfaced as `X_CLI_UNEXPECTED` wrapping Bun's own text — "Failed to start
// server. Is port 3000 in use?", a guess phrased as a question — with `fix: x doctor --json`, a
// command whose output does not mention the port. Port 3000 being taken by another project is the
// normal case on a developer machine, and `--port` was never named.
//
// A second `x dev` on ONE checkout failed later and worse. Embedded PGlite is a single-writer data
// directory, so the second boot died on `X_DB_UNAVAILABLE` while creating the jobs table, whose
// `fix:` reads "run `x dev` to use the embedded PGlite" — naming the command that had just failed.
//
// The lock file is what makes the second one nameable at all: nothing else in the process can tell
// "another dev server owns this directory" from "the database is broken".

// why: Bun has no hard link, mkdir or unlink — and `linkSync` is the one-syscall atomic
// create-if-absent the claim rests on.
import { linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { stringField, UltimateError } from '@ultimat3/core';
import { commandName } from './dev-command-name';
import {
  DevHeldUnnamedError,
  DevLockUnreadableError,
  DevPortInUseError,
  DevStateUnwritableError,
} from './dev-lock-errors';
import {
  clearLock,
  DEV_LOCK_FILE,
  type DevLock,
  handOver,
  holdsLock,
  isCopiedLock,
  isProcessAlive,
  liveDevLock,
  lockedDir,
  lockPath,
  lockText,
  parseLock,
  putLock,
  runsHere,
  stagingPath,
  writeLock,
} from './dev-lock-file';
import { type PortOwner, portOwner } from './dev-lock-holder-dir';
import { reusedPid, startedOf } from './dev-lock-identity';
import type { PortHolder } from './dev-lock-port-holder';
import {
  dropPresence,
  heldElsewhere,
  holdPresence,
  lockedHost,
  PRESENCE_FILE,
  pidsAreHere,
  stopThereFix,
  whoElsewhere,
} from './dev-lock-presence';
import { stealStale } from './dev-lock-steal';
import { freeDevPortPair } from './port-pair-free';
import { stopRunStartFix } from './stop-run-start';

export { netstatListener, portHolder, tasklistImage } from './dev-lock-port-holder';
// Re-exported: the lock as a file and the port refusal's holder, split out at the file ceiling.
export type { DevLock, PortHolder };
// Re-exported: `cmd-stop.ts` asks the same question before it signals.
export {
  clearLock,
  DEV_LOCK_FILE,
  isProcessAlive,
  liveDevLock,
  lockPath,
  parseLock,
  reusedPid,
  writeLock,
};

/**
 * Refused before boot, so the failure names the process holding the directory.
 *
 * The lock is on the CHECKOUT, not on the database, and the cause says so. `x dev` is one process
 * running every role (`role-start.ts`), so a second one is unsupported whatever the services are.
 * The embedded-Postgres sentence is appended only when the database actually IS embedded — with an
 * external `DATABASE_URL` it would name a mechanism that is not in play, which is the same defect
 * as the message this whole module replaced.
 */
export class DevAlreadyRunningError extends UltimateError {
  constructor(input: {
    readonly lock: DevLock;
    readonly stateDir: string;
    /** True when this checkout's database is the embedded one. */
    readonly embeddedDb?: boolean;
    /**
     * The refused command's own words (`['db', 'seed', 'dev']`), for one that needs the embedded
     * database to itself: the fix then stops the holder, runs it, and starts `x dev` again.
     */
    readonly resume?: readonly string[];
    /** Why the holder could not do the work itself, when it was asked: closes the cause. */
    readonly unanswered?: string;
    /**
     * The read-only command that says whether a request the holder may have run did run (`['db',
     * 'status']`): set when the request was sent and its answer lost, so the fix reads, never
     * repeats — a rollback asked twice reverses two migrations.
     */
    readonly settle?: readonly string[];
    /** The holder runs on another host over this folder: only there it is stopped. */
    readonly elsewhere?: boolean;
  }) {
    const single =
      input.embeddedDb === true
        ? ' — embedded Postgres is a single-writer data directory, so a second one cannot open it'
        : ' — x dev runs every role in one process, so a second one on this checkout is unsupported';
    // `ui.shot` boots a server inside the agent's own session: `x stop` ends that session.
    const { command } = input.lock;
    const other = command === undefined || command === 'x dev' ? undefined : command;
    const runs =
      other === undefined
        ? 'is already running x dev on'
        : `is ${other}, with a server of its own on`;
    const ends = other === undefined ? '' : `ends that ${other}; `;
    const elsewhere = input.elsewhere === true;
    const who = elsewhere ? whoElsewhere(input.lock) : `pid ${String(input.lock.pid)}`;
    super({
      code: 'X_DEV_ALREADY_RUNNING',
      cause: `${who} ${runs} ${input.lock.url} and holds ${input.stateDir}${single}${input.unanswered === undefined ? '' : `; asked to do it instead, ${input.unanswered}`}`,
      // `x stop`, not `kill <pid>`: a kill returns before the drain ends and the next boot refuses.
      fix: elsewhere
        ? stopThereFix(input.lock)
        : input.settle !== undefined
          ? `${stopRunStartFix(input.settle)}   # the request may have run before its answer was lost: read the ledger before asking again`
          : input.resume === undefined
            ? `x stop --json   # ${ends}or use the one already running at ${input.lock.url}`
            : `${stopRunStartFix(input.resume)}   # ${ends}the embedded database takes one process at a time; pass the flags you passed`,
      meta: { pid: input.lock.pid, port: input.lock.port, stateDir: input.stateDir },
    });
  }
}

/**
 * Is anything listening? A successful bind-then-close is the only answer that does not lie.
 *
 * PROBE THE ADDRESS THE SERVER WILL BIND, which is why the hostname is a parameter and why the
 * caller passes `DEV_BINDING.hostname` rather than accepting a default. Probing a wider address
 * than the server uses is not the safe direction: `0.0.0.0` reports "in use" whenever ANY interface
 * holds the port, so a neighbour bound to one LAN address would refuse a boot that would have
 * succeeded on loopback. Probing a narrower one misses a holder the server would collide with.
 * Matching is the only rule that is right in both directions.
 */
export const isPortBound = (port: number, hostname: string): boolean => {
  try {
    const probe = Bun.listen({ hostname, port, socket: { data() {} } });
    probe.stop(true);
    return false;
  } catch {
    return true;
  }
};

/**
 * The claim's two filesystem writes. A seam, so a test can see what a rival would read between
 * them without replacing `node:fs` for every module in its process (`mock.module` never undoes).
 */
export interface ClaimFiles {
  readonly write: (path: string, text: string) => void;
  readonly link: (existing: string, path: string) => void;
}

const NODE_CLAIM_FILES: ClaimFiles = {
  write: (path, text) => writeFileSync(path, text),
  link: (existing, path) => linkSync(existing, path),
};

/**
 * Take the lock, or answer `false` because someone else holds it.
 *
 * Written whole to a staging file first, then `linkSync`ed into place: the link is the create AND
 * the exclusivity in ONE syscall (`EEXIST` when the name is taken), so two boots racing this cannot
 * both come back `true` — and the lock path never exists without its contents. It was `openSync(
 * path, 'wx')` and THEN a write; a racing preflight that read the file between the two parsed an
 * empty lock as stale, unlinked the live claim and took the slot itself.
 *
 * Only `EEXIST` is "someone else has it". Any other refusal of the staging write or the link — a
 * `.x/` this user may not write, a filesystem without hard links — is `X_DEV_STATE_UNWRITABLE`
 * naming the directory and the errno, the original kept as its `sourceError`.
 */
function claimExclusive(
  stateDir: string,
  path: string,
  lock: DevLock,
  files: ClaimFiles = NODE_CLAIM_FILES,
): boolean {
  const staged = stagingPath(path);
  try {
    files.write(staged, lockText(lock));
  } catch (error) {
    throw new DevStateUnwritableError({ stateDir, error });
  }
  try {
    files.link(staged, path);
    return true;
  } catch (error) {
    // Same rule as `isProcessAlive` above: read the field, never cast and dereference.
    if (stringField(error, 'code') === 'EEXIST') return false;
    throw new DevStateUnwritableError({ stateDir, error });
  } finally {
    try {
      unlinkSync(staged);
    } catch {
      // Already gone; the staging name is unique to this call, so nothing else can need it.
    }
  }
}

/**
 * The lock's bytes right now, or `null` when there is no file to read. Total: a rival's steal may
 * remove the file between `exists()` and the read, and that is "absent", never a bare `ENOENT`.
 */
const readRaw = async (path: string): Promise<string | null> => {
  const file = Bun.file(path);
  try {
    return (await file.exists()) ? await file.text() : null;
  } catch {
    return null;
  }
};

/** Whatever is on disk right now, or `null` if it is absent or half-written. */
const readLock = async (path: string): Promise<DevLock | null> => {
  const raw = await readRaw(path);
  return raw === null ? null : parseLock(raw);
};

/**
 * Remove the lock `judged` was read from, for a caller that found its pid reused (`x stop`). Under
 * the same guard a boot's steal holds, and only while the file still holds those bytes: a claim
 * made since is another `x dev`'s, and is never deleted.
 */
export function clearStaleLock(stateDir: string, judged: DevLock): void {
  const path = lockPath(stateDir);
  let raw: string;
  try {
    raw = readFileSync(path, 'utf-8');
  } catch {
    return;
  }
  const now = parseLock(raw);
  if (now === null || now.pid !== judged.pid || now.started !== judged.started) return;
  const mine: DevLock = { pid: process.pid, port: 0, url: '', startedAt: new Date().toISOString() };
  stealStale({
    path,
    judged: raw,
    claim: (guard) => claimExclusive(stateDir, guard, mine),
    alive: isProcessAlive,
  });
}

export interface PreflightInput {
  readonly stateDir: string;
  readonly port: number;
  /** The address the web role will bind. Probed exactly, never widened — see `isPortBound`. */
  readonly hostname: string;
  /** True when this checkout's database is the embedded one; only shapes the message. */
  readonly embeddedDb?: boolean;
  /** This process's supervisor (`supervisorPid`): a lock it holds is this claim's to take over. */
  readonly supervisor?: number | undefined;
  /** The supervisor picked this port (`PORT_PICKED`): refused, the lock is its for the next try. */
  readonly picked?: boolean;
  /** Injected by the test; `isPortBound` in production. */
  readonly portBound?: (port: number, hostname: string) => boolean;
  readonly alive?: (pid: number) => boolean;
  readonly holder?: (port: number) => Promise<PortOwner>;
  /** Injected by the test; `node:fs` in production. */
  readonly files?: ClaimFiles;
}

export interface PreflightResult {
  readonly clearedStale: boolean;
  /** What was claimed: `writeLock` refines it with the address the server bound. */
  readonly lock: DevLock;
  /**
   * Give the directory back. The caller runs it when the boot it was preflighting FAILED —
   * `serve.ts`'s `releaseBoot` shape — because a claim held by a process that gave up refuses
   * every later boot in that shell for a pid that is gone. Taken from the supervisor, it goes back
   * to it, `waiting`: it starts another child on the next save, and `x stop` must find it.
   *
   * `nobody` when this process was told to stop, which ends the supervisor too; `supervisor` when
   * that one starts another child at once (a picked port was taken), whoever had the lock before.
   */
  release(to?: 'nobody' | 'supervisor'): void;
}

/** Rounds of claim-or-clear before the lock is reported unreadable, and the wait on a busy steal. */
const CLAIM_ROUNDS = 200;
const STEAL_BUSY_MS = 5;

/** What the claim found: a stale lock it cleared, or its own supervisor's, which it took over. */
interface Claim {
  readonly clearedStale: boolean;
  readonly from?: DevLock;
}

/** Whether another process has the folder, and the same asked once more: free, it is this one's. */
interface FolderHold {
  readonly busy: boolean;
  readonly ask: () => Promise<boolean>;
}

/** What a claim alone reads of the preflight: the port is asked for, and never probed. */
export type ClaimInput = Omit<PreflightInput, 'picked' | 'portBound' | 'holder'>;

/**
 * The claim, clearing a stale lock on the way. Each round claims, or reads the holder and refuses a
 * live one, or clears a stale one under `dev.lock.steal` (`stealStale`) and goes round again — so a
 * lock that changed hands mid-round is judged afresh, never deleted by path. A rival's fresh claim
 * then reads as live and is refused; an unlink after an unguarded read deleted it, and two boots
 * shared one `.x/pgdata`.
 *
 * `presence.busy`: another process has the folder, so nothing is claimed or cleared, and its lock is
 * read for the refusal alone. One that gives the folder back meanwhile, a boot that failed say, leaves
 * it to this claim. One of 33.4 has no presence: its lock is live by its process or its database.
 */
async function claimOrClearStale(
  input: ClaimInput,
  mine: DevLock,
  presence: FolderHold,
): Promise<Claim> {
  const path = lockPath(input.stateDir);
  const alive = input.alive ?? isProcessAlive;
  let { busy } = presence;
  let clearedStale = false;
  let held: DevLock | null = null;
  for (let rounds = CLAIM_ROUNDS; rounds > 0; rounds -= 1) {
    if (!busy && claimExclusive(input.stateDir, path, mine, input.files)) return { clearedStale };
    const raw = await readRaw(path);
    const now = raw === null ? null : parseLock(raw);
    // `held` keeps the last identity read: a half-written file parses as `null` for microseconds.
    held = now ?? held;
    const copied = now !== null && isCopiedLock(now, input.stateDir);
    const here = now !== null && !copied && (await runsHere(now, now, alive));
    const elsewhere =
      now !== null && !copied && !here && (await heldElsewhere(input.stateDir, now, busy));
    if (now !== null && (here || elsewhere)) {
      throw new DevAlreadyRunningError({
        lock: now,
        stateDir: input.stateDir,
        elsewhere,
        ...(input.embeddedDb === undefined ? {} : { embeddedDb: input.embeddedDb }),
      });
    }
    if (busy) {
      // Taken an instant ago: its lock is on its way.
      await Bun.sleep(STEAL_BUSY_MS);
      busy = await presence.ask();
      // This one's from here on, and never asked for again: the wait took none of the claim's rounds.
      if (!busy) rounds = CLAIM_ROUNDS;
      continue;
    }
    // Stale: a hard kill, a copied project's, or a file nothing here wrote. No bytes read (a
    // directory at the lock's path, say) leaves nothing to compare, so nothing is removed and the
    // claim decides alone.
    clearedStale = true;
    if (raw === null) continue;
    const outcome = stealStale({
      path,
      judged: raw,
      claim: (guard) => claimExclusive(input.stateDir, guard, mine, input.files),
      alive: isProcessAlive,
    });
    if (outcome === 'busy') await Bun.sleep(STEAL_BUSY_MS);
  }
  // No live holder was read in all that time, whoever the lock names.
  if (busy) {
    const at = join(input.stateDir, PRESENCE_FILE);
    throw new DevHeldUnnamedError({ stateDir: input.stateDir, path: at });
  }
  // NEVER `mine`, which is what it fell back to: with an unparseable lock that could not be
  // cleared, both reads answered `null` and the refusal named THIS pid as the holder — `kill
  // <self>` as the remedy for a file nobody could read.
  const holder = (await readLock(path)) ?? held;
  if (holder === null) throw new DevLockUnreadableError({ path, stateDir: input.stateDir });
  throw new DevAlreadyRunningError({
    lock: holder,
    stateDir: input.stateDir,
    ...(input.embeddedDb === undefined ? {} : { embeddedDb: input.embeddedDb }),
  });
}

/**
 * Take this checkout for the calling process, clearing a stale lock, or refuse for the live `x dev`
 * that has it. `preflight` without the port: a supervisor claims with it before its first child has
 * loaded (`dev-lock-ahead.ts`).
 */
export async function claimDevLock(input: ClaimInput): Promise<Claim & { readonly lock: DevLock }> {
  // The lock lives inside the state directory, which the database has not created yet — this runs
  // before anything boots, which is the whole point of it.
  try {
    mkdirSync(input.stateDir, { recursive: true });
  } catch (error) {
    throw new DevStateUnwritableError({ stateDir: input.stateDir, error });
  }
  const command = commandName();
  const mine: DevLock = {
    pid: process.pid,
    port: input.port,
    // Refined by `writeLock` once the server reports the address it really bound; until then this
    // is what the refusal prints, and it is the address the boot is about to ask for.
    url: `http://${input.hostname}:${input.port}`,
    startedAt: new Date().toISOString(),
    ...lockedDir(input.stateDir),
    ...lockedHost(),
    ...(command === undefined ? {} : { command }),
    ...(await startedOf(process.pid)),
    ...(input.supervisor === undefined
      ? {}
      : { supervisor: { pid: input.supervisor, ...(await startedOf(input.supervisor)) } }),
  };
  // Its supervisor's: that one holds the folder for both, and nobody else takes a lock whose holder
  // lives, so one rename is the whole hand-over. The start time too: two containers of one image
  // number their processes alike.
  const ahead = await readLock(lockPath(input.stateDir));
  const theirs = mine.supervisor;
  const same = ahead?.pid === theirs?.pid && ahead?.started === theirs?.started;
  if (ahead !== null && theirs !== undefined && same && pidsAreHere(ahead)) {
    putLock(input.stateDir, mine);
    // One that has it already says so at once; one of 33.4, upgraded under this child, has nothing.
    await holdPresence(input.stateDir, 1);
    return { clearedStale: false, from: ahead, lock: mine };
  }
  let presence = await holdPresence(input.stateDir);
  const ask = async (): Promise<boolean> => {
    presence = await holdPresence(input.stateDir, 1);
    return presence === 'busy';
  };
  try {
    const hold = { busy: presence === 'busy', ask };
    return { ...(await claimOrClearStale(input, mine, hold)), lock: mine };
  } catch (error) {
    if (presence === 'taken') dropPresence(input.stateDir);
    throw error;
  }
}

/** The refusal of a taken web port, whoever met it: this preflight, or the bind seconds later. */
export async function portTakenError(
  input: Pick<PreflightInput, 'port' | 'hostname' | 'portBound' | 'holder'>,
): Promise<DevPortInUseError> {
  const bound = input.portBound ?? isPortBound;
  return new DevPortInUseError({
    port: input.port,
    // A pair, never `port + 1`: `x dev` binds two ports, so the holder is most often another
    // `x dev` whose sync role already sits on `port + 1`. Asked, because a third may sit on the
    // next pair, and a fix naming it fails again.
    suggestion: await freeDevPortPair(input.port, (port) => !bound(port, input.hostname)),
    holder: await (input.holder ?? portOwner)(input.port),
  });
}

/**
 * Run before anything boots, and it CLAIMS: it returns holding the directory, never having merely
 * looked at it.
 *
 * That is the fix, not a detail. `preflight` read the lock, `startDev` booted for seconds, and
 * `writeLock` ran last — so two `x dev` in one checkout both passed the check and both opened
 * `.x/pgdata`, `X_DEV_ALREADY_RUNNING` was unreachable, and what the operator actually got was
 * `X_DB_UNAVAILABLE` whose `fix:` reads "run `x dev`" — the incident this file's own header
 * records. The claim closes the window it names.
 *
 * The stale path still exists and is still normal (a hard kill leaves a lock behind): the file is
 * removed (`claimOrClearStale`) and the claim retried. A retry that ALSO loses is another boot
 * that claimed the cleared slot in that instant, which is a refusal and not a third boot.
 */
export const preflight = async (input: PreflightInput): Promise<PreflightResult> => {
  const { clearedStale, from, lock: mine } = await claimDevLock(input);
  const release: PreflightResult['release'] = (to) => {
    if (to === 'supervisor') handOver(input.stateDir, mine);
    else if (from === undefined || to === 'nobody') clearLock(input.stateDir);
    else if (holdsLock(input.stateDir)) putLock(input.stateDir, { ...from, waiting: true });
  };

  if ((input.portBound ?? isPortBound)(input.port, input.hostname)) {
    // Released before the throw: the remedy this refusal prints is `x dev --port <n>`, and a claim
    // left behind would answer that command with X_DEV_ALREADY_RUNNING naming the process that
    // just exited on it.
    release(input.picked === true ? 'supervisor' : undefined);
    throw await portTakenError(input);
  }
  return { clearedStale, lock: mine, release };
};
