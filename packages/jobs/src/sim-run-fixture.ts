// One simulated run: the program's commands, its workers, a relay and the leader's re-drive over one
// store, moved one call at a time by a seeded schedule. Real `jobWorker().tick()`, real
// `executeJob`, real `outboxRelay().tick()`: only time, the wire and the bodies are the simulator's.

import type { Ctx } from '@ultimat3/core';
import { ctxOf, renderThrowable } from '@ultimat3/core';
import type { JobDriver, JobState } from './driver';
import { installJobDriver, isJobState } from './driver';
import type { AnyJobHandle } from './job';
import { registeredJobs, resetJobs, restoreJobs } from './job';
import { resetLimiters } from './limiter';
import { outboxRelay } from './outbox-relay';
import { redriveLostSettles } from './settle-redrive';
import { simClient } from './sim-client-fixture';
import type { SimActor, SimCall, SimFleet } from './sim-fleet-fixture';
import { isSimFault, simFault, simFleet, simOwner } from './sim-fleet-fixture';
import type { SimEnding, SimHistory, SimRecorded } from './sim-history-fixture';
import { simNames } from './sim-history-fixture';
import { declareSimJobs, SIM_QUEUE, SIM_TENANT } from './sim-jobs-fixture';
import { simOutbox } from './sim-outbox-fixture';
import type { SimCommand, SimFault, SimProgram } from './sim-program-fixture';
import { SIM_HEARTBEAT_MS, SIM_PATIENCE_MS, SIM_VISIBILITY_MS } from './sim-program-fixture';
import { simRandom } from './sim-random-fixture';
import type { SimBackend, SimStore } from './sim-store-fixture';
import { SIM_EPOCH_MS, simTime } from './sim-time-fixture';
import type { SimLog, SimSignals, SimViewOptions } from './sim-view-fixture';
import { simView } from './sim-view-fixture';
import type { Worker } from './worker';
import { jobWorker } from './worker';

/** Moves before a run that never goes quiet is called stuck. A usual one takes a hundred. */
const MAX_MOVES = 20_000;
const POLL_MS = 2_000;
/** How long the relay and the leader rest after a pass that left something behind. */
const RELAY_REST_MS = 1_000;
const REDRIVE_REST_MS = 95_000;
const MAX_REDRIVES = 4;

export async function runSimProgram(program: SimProgram, store: SimStore): Promise<SimHistory> {
  const random = simRandom(program.seed, 'schedule');
  const time = simTime(simOwner, simRandom(program.seed, 'bodies'));
  const jobs = registeredJobs();
  resetJobs();
  resetLimiters();
  let backend: SimBackend | undefined;
  let release: (() => void) | undefined;
  try {
    let between = (): Promise<void> => Promise.resolve();
    backend = await time.real(() => store.open(time.clock, () => between()));
    const world = simWorld(program, backend, time, random);
    between = world.between;
    release = installJobDriver(world.ambient);
    return await world.run();
  } finally {
    release?.();
    time.release();
    await backend?.close();
    resetLimiters();
    resetJobs();
    restoreJobs(jobs);
  }
}

function simWorld(
  program: SimProgram,
  backend: SimBackend,
  time: ReturnType<typeof simTime>,
  random: ReturnType<typeof simRandom>,
) {
  const events: SimRecorded[] = [];
  const trace: string[] = [];
  const unexpected: string[] = [];
  const names = simNames();
  /** Every row this run ever learned of: what is asked for its ending. */
  const rows = new Set<string>();
  /** What each row is doing, as the calls that landed say: what a command waits for. */
  const doing = new Map<string, 'running' | 'waiting' | 'elsewhere'>();
  const log: SimLog = {
    record: (event) => {
      events.push({ ...event, at: time.now() });
      if (event.is === 'claimed') doing.set(event.id, 'running');
      else if (event.is === 'settled' && event.landed) {
        doing.set(event.id, event.state === 'ready' ? 'waiting' : 'elsewhere');
      } else if (event.is === 'buried' || event.is === 'cancelled') doing.delete(event.id);
    },
    trace: (line) => trace.push(line),
    names: {
      run: names.run,
      row: (id) => {
        rows.add(id);
        return names.row(id);
      },
    },
  };
  let dues: number[] = [];
  const leases = new Map<string, number>();
  /** How many rows a claim could take now, at most: what is due, and every lease that lapsed. */
  const claimable = (): number => {
    const now = time.now();
    return [...dues, ...leases.values()].filter((at) => at <= now).length;
  };
  /** Rows whose hook a store says is owed, and the re-drives that have passed each one by. */
  const debts = new Map<string, number>();
  let pending = 0;
  let relayAt = 0;
  let redriveAt = 0;
  const signals: SimSignals = {
    now: time.now,
    due: (at) => dues.push(at),
    leased: (id, until) => {
      if (until === undefined) leases.delete(id);
      else leases.set(id, until);
    },
    drained: () => {
      const now = time.now();
      dues = dues.filter((at) => at > now);
      for (const [id, until] of leases) if (until <= now) leases.delete(id);
    },
    owed: (id, owes) => {
      if (!owes) debts.delete(id);
      else {
        debts.set(id, 0);
        redriveAt = Math.max(redriveAt, time.now() + REDRIVE_REST_MS);
      }
    },
  };
  const fleet: SimFleet = simFleet(time);
  const viewOptions: SimViewOptions = { driver: backend.driver, fleet, log, signals };
  const views = new Map<SimActor, JobDriver>();
  const viewOf = (actor: SimActor): JobDriver => {
    const view = views.get(actor) ?? simView(actor, viewOptions);
    views.set(actor, view);
    return view;
  };
  // A body's own reach for the queue (its `limiter()`) goes through the process running it.
  const ambient: JobDriver = new Proxy(backend.driver, {
    get: (target, key) => {
      const actor = fleet.current();
      return Reflect.get(actor === undefined ? target : viewOf(actor), key);
    },
  });

  const handles: readonly AnyJobHandle[] = declareSimJobs({ program, fleet, log });
  const workers = new Map<SimActor, Worker>();
  const inFlight = new Set<Promise<unknown>>();
  const contextOf = (actor: SimActor) => (): Ctx =>
    ctxOf({ role: 'worker', signal: actor.drain.signal });

  let spawned = 0;
  const spawnWorker = (): void => {
    const skew = program.workers[spawned % program.workers.length] ?? 0;
    spawned += 1;
    const actor = fleet.spawn('worker', `w${spawned}`);
    workers.set(
      actor,
      jobWorker({
        driver: viewOf(actor),
        workerId: actor.name,
        queues: [SIM_QUEUE],
        concurrency: program.slots,
        visibilityTimeoutMs: SIM_VISIBILITY_MS,
        heartbeatIntervalMs: SIM_HEARTBEAT_MS,
        pollIntervalMs: POLL_MS,
        schedule: time.renewals,
        clock: { ...time.clock, now: () => new Date(time.now() + skew) },
        context: contextOf(actor),
        drainOnShutdown: false,
      }),
    );
  };
  let relay = fleet.spawn('relay', 'relay1');
  let leader = fleet.spawn('leader', 'leader1');
  let replaced = 1;
  while (spawned < program.workers.length) spawnWorker();

  /** Start `work` as `actor` and forget it: a planted fault ends it quietly, nothing else does. */
  const start = (actor: SimActor, work: () => Promise<unknown>, ended: () => void): void => {
    const task = fleet
      .as(actor, work)
      .catch((error: unknown) => {
        if (!isSimFault(error)) unexpected.push(`${actor.name}: ${renderThrowable(error)}`);
      })
      .finally(() => {
        inFlight.delete(task);
        ended();
      });
    inFlight.add(task);
  };

  /** A dead process is replaced, as an orchestrator restarts it: the fleet keeps its size. */
  const died = (actor: SimActor): void => {
    log.record({ is: 'died', worker: actor.name });
    if (actor.role === 'worker') {
      spawnWorker();
      return;
    }
    replaced += 1;
    if (actor.role === 'relay') relay = fleet.spawn('relay', `relay${replaced}`);
    else leader = fleet.spawn('leader', `leader${replaced}`);
  };

  const client = simClient({
    backend,
    handles,
    clock: time.clock,
    now: time.now,
    view: viewOptions,
    log,
    unexpected,
  });

  let faults = 0;
  /** The fault this call meets, if the seed says one does and the program allows another. */
  const drawFault = (call: SimCall): SimFault | undefined => {
    const [first, ...rest] = program.faults;
    if (first === undefined || faults >= program.maxFaults) return undefined;
    // A call that changes the store is where a death or a lost answer leaves something half done.
    const rate = call.changes ? program.faultRate * 2 : program.faultRate;
    if (!random.chance(rate)) return undefined;
    return random.pick([first, ...rest]);
  };

  const suffer = async (call: SimCall, fault: SimFault): Promise<void> => {
    const { actor } = call;
    if (fault === 'drain' && actor.role !== 'worker') return land(call);
    faults += 1;
    log.record({ is: 'fault', fault, on: `${actor.name} ${call.label}` });
    log.trace(`${time.now()} fault ${fault} on ${actor.name} ${call.label}`);
    if (fault === 'crash') {
      if (random.chance(0.5)) await call.send();
      fleet.kill(actor);
      return died(actor);
    }
    if (fault === 'orphan') {
      fleet.kill(actor, call);
      return died(actor);
    }
    if (fault === 'refused' || fault === 'lost-answer') {
      fleet.take(call);
      if (fault === 'lost-answer') await call.send();
      return call.refuse(simFault(`${call.label}: ${fault}`));
    }
    if (fault === 'stall') {
      actor.stalledUntil = time.now() + SIM_VISIBILITY_MS + 1 + random.int(60_000);
      return;
    }
    if (fault === 'jump') {
      return time.moveTo(time.now() + random.pick([4_000, SIM_VISIBILITY_MS + 1, 600_000]));
    }
    fleet.drain(actor);
    spawnWorker();
  };

  /** One half of a call: it lands on the store, or its answer reaches whoever sent it. */
  const land = async (call: SimCall): Promise<void> => {
    fleet.take(call);
    if (call.stage === 'unanswered') return call.answer();
    await call.send();
    if (call.stage === 'orphaned') return;
    if (random.chance(0.25)) {
      call.stage = 'unanswered';
      return fleet.park(call);
    }
    call.answer();
  };

  const awake = (actor: SimActor): boolean => !actor.dead && actor.stalledUntil <= time.now();
  const free = (actor: SimActor): boolean =>
    awake(actor) &&
    !actor.draining &&
    !actor.asking &&
    actor.restsUntil <= time.now() &&
    actor.held.filter((held) => held.stage !== 'over').length < program.slots &&
    actor.held.every((held) => held.stage !== 'claimed');

  type Move = () => Promise<void> | void;
  const commands = [...program.commands];

  /** Its time has come, and its moment with it, or it has waited for that long enough. */
  const ready = (command: SimCommand, now: number): boolean => {
    const since = now - SIM_EPOCH_MS - command.at;
    if (since < 0 || command.upon === undefined || since >= SIM_PATIENCE_MS) return since >= 0;
    const row = client.answered(command);
    return row !== undefined && doing.get(names.row(row)) === command.upon;
  };

  /** Everything that can happen now, in an order the seed's picks can be replayed over. */
  const moves = (): readonly Move[] => {
    const now = time.now();
    const next: Move[] = [];
    for (const call of fleet.calls) {
      if (call.stage !== 'orphaned' && !awake(call.actor)) continue;
      next.push(() => {
        const fault = call.stage === 'unsent' ? drawFault(call) : undefined;
        return fault === undefined ? land(call) : suffer(call, fault);
      });
    }
    for (const timer of time.timers()) {
      const owner = timer.owner as SimActor | undefined;
      if (timer.at > now || (owner !== undefined && !awake(owner))) continue;
      next.push(() => {
        if (timer.every === undefined) time.drop(timer);
        else timer.at = now + timer.every;
        timer.fire();
      });
    }
    const command = commands[0];
    if (command !== undefined && ready(command, now)) {
      next.push(async () => {
        commands.shift();
        // An enqueue cut in two is not judged: its row can be claimed before anyone records it.
        statements = command.do === 'cancel' || command.do === 'retry' ? 0 : undefined;
        try {
          await time.real(() => client.obey(command));
        } catch (error) {
          // Cut between two statements: the client was never answered, and asks nothing more.
          if (!isSimFault(error)) throw error;
          log.trace(`${time.now()} client ${command.do} was never answered`);
          const row = command.do === 'cancel' ? client.answered(command) : undefined;
          if (row !== undefined) log.record({ is: 'cut', id: names.row(row) });
          dues.push(time.now());
        }
        statements = undefined;
        if (command.do === 'enqueue' && command.via === 'commit') pending += 1;
      });
    }
    // One claim out per row it could take: more would only be told there is nothing.
    if (claimable() > [...workers.keys()].filter((one) => one.asking && !one.dead).length) {
      for (const [actor, worker] of workers) {
        if (!free(actor)) continue;
        next.push(() => {
          actor.asking = true;
          start(actor, worker.tick, () => {
            if (actor.asking) actor.restsUntil = time.now() + POLL_MS;
            actor.asking = false;
          });
        });
      }
    }
    if (pending > 0 && relayAt <= now && awake(relay) && !relay.asking) {
      const actor = relay;
      next.push(() => {
        actor.asking = true;
        const pass = outboxRelay({
          store: simOutbox(actor, backend.outbox(actor.name), viewOptions),
          driver: viewOf(actor),
          clock: time.clock,
          drainOnShutdown: false,
        });
        start(actor, pass.tick, () => {
          actor.asking = false;
          relayAt = time.now() + RELAY_REST_MS;
          outboxMoved = true;
        });
      });
    }
    if (debts.size > 0 && redriveAt <= now && awake(leader) && !leader.asking) {
      const actor = leader;
      next.push(() => {
        actor.asking = true;
        redriveAt = now + REDRIVE_REST_MS;
        // Passed by every time, it is a debt the store lost: the judge's to name, not to wait for.
        for (const [id, passes] of debts) {
          if (passes >= MAX_REDRIVES) debts.delete(id);
          else debts.set(id, passes + 1);
        }
        const pass = { driver: viewOf(actor), context: contextOf(actor), clock: time.clock };
        start(
          actor,
          () => redriveLostSettles(pass),
          () => {
            actor.asking = false;
          },
        );
      });
    }
    return next;
  };
  let outboxMoved = false;

  /** Statements the client's call has sent; `undefined` while it is not the client's turn. */
  let statements: number | undefined;
  /** Between two statements of a client's call: others move, or its connection is gone. */
  const between = async (): Promise<void> => {
    if (statements === undefined) return;
    statements += 1;
    if (program.split !== true || statements === 1 || random.chance(0.4)) return;
    const sent = statements;
    statements = undefined;
    await time.simulated(async () => {
      for (let left = 1 + random.int(4); left > 0; left -= 1) {
        await time.turn();
        await fleet.bury();
        const [first, ...rest] = moves();
        if (first === undefined) return;
        time.moveTo(time.now() + 1);
        await random.pick([first, ...rest])();
      }
    });
    statements = sent;
    if (random.chance(0.15)) throw simFault('the connection was lost between two statements');
  };

  /** When something happens next, once nothing can happen now. */
  const later = (): number | undefined => {
    const now = time.now();
    const stalls = fleet.actors
      .filter((one) => !one.dead)
      .flatMap((one) => [one.stalledUntil, one.restsUntil]);
    const command = commands[0];
    const instants = [
      ...time.timers().map((timer) => timer.at),
      ...stalls,
      ...(command === undefined
        ? []
        : [SIM_EPOCH_MS + command.at, SIM_EPOCH_MS + command.at + SIM_PATIENCE_MS]),
      ...dues,
      ...leases.values(),
      ...(pending > 0 ? [relayAt] : []),
      ...(debts.size > 0 ? [redriveAt] : []),
    ].filter((at) => at > now);
    return instants.length === 0 ? undefined : Math.min(...instants);
  };

  const endingOf = async (jobId: string): Promise<SimEnding> => {
    const row = await backend.driver.tenantJobs?.status({ jobId, tenantId: SIM_TENANT });
    const state: JobState | undefined =
      row !== undefined && isJobState(row.state) ? row.state : undefined;
    return { id: names.row(jobId), state, attempt: row?.attempt };
  };

  const run = async (): Promise<SimHistory> => {
    let stuck: string | undefined;
    for (let move = 0; ; move += 1) {
      await time.turn();
      await fleet.bury();
      if (outboxMoved) {
        outboxMoved = false;
        pending = await time.real(() => backend.outbox('client').pendingCount());
      }
      const [first, ...rest] = moves();
      if (first === undefined) {
        const next = later();
        if (next === undefined) break;
        time.moveTo(next);
        continue;
      }
      if (move > MAX_MOVES) {
        stuck = `still moving after ${MAX_MOVES} moves`;
        break;
      }
      // Every move costs a millisecond, so no two rows are ever due at one instant by accident.
      time.moveTo(time.now() + 1);
      await random.pick([first, ...rest])();
    }
    if (stuck === undefined && inFlight.size > 0) {
      stuck = `${inFlight.size} passes wait on something nothing will ever settle`;
    }
    for (const actor of fleet.actors) if (!actor.dead) fleet.kill(actor);
    await time.turn();
    await fleet.bury();
    return time.real(async () => ({
      events,
      trace,
      unexpected,
      stuck,
      endings: await Promise.all([...rows].map(endingOf)),
      unpublished: await backend.outbox('client').pendingCount(),
    }));
  };

  return { ambient, between, run };
}
