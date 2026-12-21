// The live SMTP suite's certificate probe against peers that do not finish the STARTTLS dance: one
// that hangs up after EHLO and one that never says a word. Each must settle as a coded refusal
// naming the stage it stopped at — never park until the test's own timeout with a socket open.

import { afterEach, expect } from 'bun:test';
import { isUltimateError } from '@ultimat3/core';
import { presentedCertificate } from './mail-driver-conformance-smtp-fixture';
import { unitTest } from './test-types';

type Peer = 'hang-up-after-ehlo' | 'silent';

const listeners: { stop(closeActive?: boolean): void }[] = [];
/** Resolves when the peer sees a connection close — the probe's own close included. */
let closed = Promise.withResolvers<void>();

afterEach(() => {
  for (const listener of listeners.splice(0)) listener.stop(true);
  closed = Promise.withResolvers<void>();
});

const peer = (kind: Peer): string => {
  const listener = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open(socket) {
        if (kind === 'hang-up-after-ehlo') socket.write('220 peer.test ESMTP\r\n');
      },
      data(socket) {
        // The EHLO: answered by a clean close, before any STARTTLS.
        socket.end();
      },
      close() {
        closed.resolve();
      },
    },
  });
  listeners.push(listener);
  return `smtp://127.0.0.1:${listener.port.toString()}`;
};

const refusal = async (probe: Promise<string>): Promise<readonly unknown[]> => {
  try {
    await probe;
  } catch (error) {
    if (!isUltimateError(error)) throw error;
    return [error.code, error.meta?.['stage']];
  }
  return expect.unreachable('expected the probe to refuse');
};

unitTest('a peer that hangs up after EHLO refuses at ehlo, at once', async () => {
  expect(await refusal(presentedCertificate(peer('hang-up-after-ehlo'), 5_000))).toEqual([
    'X_MAIL_SEND_FAILED',
    'ehlo',
  ]);
});

unitTest(
  'a silent peer refuses at the greeting once the deadline passes, socket closed',
  async () => {
    expect(await refusal(presentedCertificate(peer('silent'), 100))).toEqual([
      'X_MAIL_SEND_FAILED',
      'greeting',
    ]);
    // The probe closed its side: the peer sees the connection end (a probe that left it open
    // parks here until the test's own timeout).
    await closed.promise;
  },
);
