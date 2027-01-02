// Single responsibility: whether a client's `LISTEN` connection still hears. The driver holds every
// session of a pool on ONE connection and says nothing of it, so a channel nobody else knows is held
// there beside them, and one notification to it, sent through the pool, answers for all of them.
//
// Never by a statement on that connection itself: on one that is half open it waits for good, and the
// driver then neither ends its sessions nor dials another (measured on Bun 1.5.0).

import { logger, renderThrowable, type Scheduler } from '@ultimat3/core';
import { raw, type SqlFragment } from './sql';

/** How long the notification has to be sent and to arrive. */
export const PROOF_MS = 2_000;

/** `unsent` is no verdict: the pool did not take the question, so it says nothing of the session. */
export type ListenVerdict = 'heard' | 'silent' | 'unsent';

export interface ListenProof {
  readonly channel: string;
  /** What the session on `channel` calls when a notification arrives. */
  heard(): void;
  /** One question at a time: one asked before the last has its answer makes that one `unsent`. */
  ask(): Promise<ListenVerdict>;
}

export function listenProof(
  send: (statement: SqlFragment) => Promise<unknown>,
  schedule: Scheduler,
): ListenProof {
  const alive = `x_alive_${crypto.randomUUID().replaceAll('-', '')}`;
  const nobody = (): void => undefined;
  let answer: (verdict: ListenVerdict) => void = nobody;
  return {
    channel: alive,
    // Whichever question it answers, one that was sent late among them: it came in now, on the
    // session that is asked about.
    heard: () => answer('heard'),
    ask: () => {
      answer('unsent');
      return new Promise((resolve) => {
        let sent = false;
        const cancel = schedule(() => answer(sent ? 'silent' : 'unsent'), PROOF_MS);
        answer = (verdict) => {
          answer = nobody;
          cancel();
          resolve(verdict);
        };
        // The command, as `announceSchemaChange` sends it: `pg_notify` is a function, whose EXECUTE a
        // role may lack, and its refusal is no verdict, so a dead session stayed dead. Spliced
        // unquoted, for it binds nothing: the name is made above, of letters, digits and `_`.
        send(raw(`NOTIFY ${alive}`)).then(
          () => {
            sent = true;
          },
          (error: unknown) => {
            logger.debug('db.listen.proof_unsent', { error: renderThrowable(error) });
          },
        );
      });
    },
  };
}
