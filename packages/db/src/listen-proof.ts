// Single responsibility: whether a client's `LISTEN` connection still hears. The driver holds every
// session of a pool on ONE connection and says nothing of it, so a channel nobody else knows is held
// there beside them, and one notification to it, sent through the pool, answers for all of them.
//
// Never by a statement on that connection itself: on one that is half open it waits for good, and the
// driver then neither ends its sessions nor dials another (measured on Bun 1.5.0).

import { logger, renderThrowable, type Scheduler } from '@ultimat3/core';
import { type SqlFragment, sql } from './sql';

/** How long the notification has to be sent and to arrive. */
export const PROOF_MS = 2_000;

/** `unsent` is no verdict: the pool did not take the question, so it says nothing of the session. */
export type ListenVerdict = 'heard' | 'silent' | 'unsent';

export interface ListenProof {
  readonly channel: string;
  /** What the session on `channel` calls when a notification arrives. */
  heard(): void;
  /** One question at a time: the caller asks again only once it has the answer. */
  ask(): Promise<ListenVerdict>;
}

export function listenProof(
  send: (statement: SqlFragment) => Promise<unknown>,
  schedule: Scheduler,
): ListenProof {
  const alive = `x_alive_${crypto.randomUUID().replaceAll('-', '')}`;
  let heard = (): void => undefined;
  return {
    channel: alive,
    heard: () => heard(),
    ask: () =>
      new Promise((resolve) => {
        let sent = false;
        const answer = (verdict: ListenVerdict): void => {
          heard = () => undefined;
          cancel();
          resolve(verdict);
        };
        const cancel = schedule(() => answer(sent ? 'silent' : 'unsent'), PROOF_MS);
        heard = () => answer('heard');
        send(sql`select pg_notify(${alive}, '')`).then(
          () => {
            sent = true;
          },
          (error: unknown) => {
            logger.debug('db.listen.proof_unsent', { error: renderThrowable(error) });
          },
        );
      }),
  };
}
