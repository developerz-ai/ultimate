// The members of this node's own seats, reconciled: the bus and the room are made to agree with who is let
// in to each seat, one step at a time per seat, whatever moved meanwhile and whichever step failed.

import type { Topic } from './channel';
import type { SyncSocket } from './socket';
import type { PresenceMember } from './sync-protocol';

/** The steps there are. Each may fail after it did what it does. */
export interface SeatSteps {
  put(name: Topic, member: PresenceMember): Promise<void>;
  drop(name: Topic, id: string): Promise<void>;
  /** `false`: nothing was there to renew. */
  touch(name: Topic, id: string): Promise<boolean>;
  tell(name: Topic, op: 'join' | 'leave', member: PresenceMember): Promise<void>;
  now(): number;
  /** How long an entry nobody renews is on the bus. */
  readonly ttlMs: number;
}

/** What one side may have of the member, and whether the step that made it so is known to have worked. */
interface Side {
  member: PresenceMember | undefined;
  sure: boolean;
}

interface Seat {
  readonly socket: SyncSocket;
  readonly name: Topic;
  /** The entry, and who the others were told is there. They fail apart, so they are known apart. */
  readonly bus: Side;
  readonly room: Side;
  /** A beat came: the entry is renewed once all else is right. */
  renew: boolean;
  /** Somebody asked since the last look: a change that the step under way did not know of. */
  asked: boolean;
  running: Promise<void> | undefined;
  /** Tries of the removal that is due, one after the other: a write that failed is none of them. */
  tries: number;
  /** While nobody holds it, its socket open or not: the bus lets the entry go by then, and this is forgotten. */
  until: number;
}

/** Tries to take a member out that nobody will ask about again. After them the entry expires. */
const REMOVE_TRIES = 3;

/** Who is let in: the actor of a seat that is held for nobody else. `null` is one, and signed in as none. */
const admitted = ({ socket, name }: Seat): string | null | undefined =>
  !socket.closed && socket.topics.has(name) ? socket.actorId : undefined;

const isOther = ({ member }: Side, actorId: string | null | undefined): boolean =>
  member !== undefined && member.actorId !== actorId;

export class PresenceSeats {
  readonly #steps: SeatSteps;
  /** By socket and topic, and only while the bus or the room may have something of the seat. */
  readonly #seats = new Map<string, Map<Topic, Seat>>();

  constructor(steps: SeatSteps) {
    this.#steps = steps;
  }

  /**
   * Make the bus and the room show what the seat is. Whoever asks while that is under way waits for the
   * same promise, which looks again before it settles. It rejects with the first step that failed and
   * that nobody has asked about since: what is known stays, and the next change of the seat, its close or
   * its beat goes on from there. A `beat` renews the entry too, and never one of somebody else's.
   */
  settle(socket: SyncSocket, name: Topic, { beat = false } = {}): Promise<void> {
    const seat = this.#seats.get(socket.id)?.get(name) ?? {
      socket,
      name,
      bus: { member: undefined, sure: true },
      room: { member: undefined, sure: true },
      renew: false,
      asked: false,
      running: undefined,
      tries: 0,
      until: Infinity,
    };
    if (seat.running === undefined && this.#isEmpty(seat)) return Promise.resolve();
    seat.asked = true;
    seat.renew ||= beat;
    if (seat.running === undefined) {
      const seats = this.#seats.get(socket.id) ?? new Map<Topic, Seat>();
      this.#seats.set(socket.id, seats.set(name, seat));
      seat.running = this.#run(seat);
    }
    return seat.running;
  }

  /** The socket is gone: what is left of its seats, each taken out. */
  close(socket: SyncSocket): readonly Promise<void>[] {
    return [...(this.#seats.get(socket.id)?.keys() ?? [])].map((name) => this.settle(socket, name));
  }

  /**
   * Whether an entry of the bus is one to show. A seat of this node's says so itself: not before the room
   * was told of its member, and not once somebody else, or nobody, is let in. Any other's is.
   */
  shows(name: Topic, { id, actorId }: PresenceMember): boolean {
    const seat = this.#seats.get(id)?.get(name);
    if (seat === undefined) return true;
    const { member, sure } = seat.room;
    return sure && member?.actorId === actorId && admitted(seat) === actorId;
  }

  /** The seats kept. */
  get size(): number {
    let size = 0;
    for (const seats of this.#seats.values()) size += seats.size;
    return size;
  }

  /** Forget the seats that were given up on, once the bus has let their entries go. */
  prune(): void {
    const now = this.#steps.now();
    for (const [id, seats] of this.#seats) {
      // One that is under way is being taken again, or taken out: it says itself how long it is kept.
      for (const [name, seat] of seats)
        if (seat.running === undefined && seat.until <= now) seats.delete(name);
      if (seats.size === 0) this.#seats.delete(id);
    }
  }

  /** Nothing is there and nobody is let in. */
  #isEmpty(seat: Seat): boolean {
    return (
      seat.bus.member === undefined &&
      seat.room.member === undefined &&
      admitted(seat) === undefined
    );
  }

  async #run(seat: Seat): Promise<void> {
    seat.tries = 0;
    try {
      for (;;) {
        try {
          // Asked first: an ask during the last look came after it.
          while (seat.asked || (await this.#step(seat))) seat.asked = false;
          if (!seat.asked) return;
        } catch (error) {
          // What failed may not be what is wanted by now. And nobody asks again for a seat nobody has.
          const again = admitted(seat) === undefined && seat.tries < REMOVE_TRIES;
          if (!seat.asked && !again) throw error;
        }
      }
    } finally {
      // With no turn between the last look and here: whoever asks from now on starts anew.
      seat.running = undefined;
      seat.until = admitted(seat) === undefined ? this.#steps.now() + this.#steps.ttlMs : Infinity;
      if (this.#isEmpty(seat)) this.#forget(seat);
    }
  }

  #forget({ socket, name }: Seat): void {
    const seats = this.#seats.get(socket.id);
    seats?.delete(name);
    if (seats?.size === 0) this.#seats.delete(socket.id);
  }

  /** The one step that is due: who is not wanted goes, then who is comes. `false` when all agree. */
  async #step(seat: Seat): Promise<boolean> {
    const { socket, name, bus, room } = seat;
    const actorId = admitted(seat);
    // A step is in doubt from the moment it is begun until it is known to have worked.
    if (isOther(bus, actorId)) {
      bus.sure = false;
      seat.tries += 1;
      await this.#steps.drop(name, socket.id);
      seat.tries = 0;
      bus.member = undefined;
      bus.sure = true;
      return true;
    }
    if (room.member !== undefined && isOther(room, actorId)) {
      room.sure = false;
      seat.tries += 1;
      await this.#steps.tell(name, 'leave', room.member);
      seat.tries = 0;
      room.member = undefined;
      room.sure = true;
      return true;
    }
    if (actorId === undefined) return false;
    if (bus.member === undefined || !bus.sure) {
      const updatedAt = this.#steps.now();
      const member: PresenceMember = { id: socket.id, actorId, meta: {}, updatedAt };
      // There from here on, for all anybody knows: a write that is refused may have been stored.
      bus.member = member;
      bus.sure = false;
      // An entry that has to be put may have been away, and a sweep, of any node, says so to the room: it is
      // told of them anew, and told of their end if that comes first.
      room.sure = false;
      seat.renew = false;
      await this.#steps.put(name, member);
      bus.sure = true;
      return true;
    }
    if (room.member === undefined || !room.sure) {
      room.member = bus.member;
      room.sure = false;
      await this.#steps.tell(name, 'join', bus.member);
      room.sure = true;
      return true;
    }
    if (!seat.renew) return false;
    seat.renew = false;
    if (!(await this.#steps.touch(name, socket.id))) bus.member = undefined; // Expired.
    return true;
  }
}
