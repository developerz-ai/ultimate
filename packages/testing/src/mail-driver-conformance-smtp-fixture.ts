// The live SMTP suite's one helper: the certificate a server presents after STARTTLS, read with
// verification off so the suite's driver can then trust exactly it (Mailpit mints a fresh
// self-signed one per start, so there is no file on the host to read it from). A peer that hangs
// up or goes quiet is a coded refusal naming the stage, inside a deadline that closes the socket.

import { renderFixShellArg } from '@ultimat3/core';
import { sendFailed } from '@ultimat3/mail/adapter';

type Stage = 'greeting' | 'ehlo' | 'starttls';

const decoder = new TextDecoder();

const pem = (der: Uint8Array): string =>
  `-----BEGIN CERTIFICATE-----\n${
    der
      .toBase64()
      .match(/.{1,64}/g)
      ?.join('\n') ?? ''
  }\n-----END CERTIFICATE-----\n`;

/** One end of the probe's socket, either side of the upgrade: all it needs is to close. */
interface Closable {
  end(): void;
}

export async function presentedCertificate(url: string, timeoutMs = 10_000): Promise<string> {
  const { hostname, port } = new URL(url);
  // Screened once: it is spliced into a `fix:`, which is pasted into a shell.
  const endpoint = renderFixShellArg(`${hostname}:${port}`, '<SMTP host>:<port>');
  const done = Promise.withResolvers<Uint8Array>();
  let stage: Stage = 'greeting';
  let upgraded = false;
  let settled = false;
  let open: Closable | undefined;

  const refuse = (detail: string): void => {
    if (settled) return;
    settled = true;
    open?.end();
    done.reject(
      sendFailed({
        driver: 'smtp',
        stage,
        detail: `the certificate probe of ${endpoint} stopped at ${stage}: ${detail}`,
        retryable: false,
        fix: `openssl s_client -starttls smtp -connect ${endpoint}   # what the server says, and when it stops`,
      }),
    );
  };
  const timer = setTimeout(() => refuse(`nothing within ${timeoutMs.toString()}ms`), timeoutMs);

  let said = '';
  // Bun keeps feeding the RAW socket's handlers after `upgradeTLS` (oven-sh/bun#26297): once the
  // upgrade is asked for, only the TLS side's events are the probe's.
  const raw = (event: () => void) => () => {
    if (!upgraded) event();
  };
  const socket = await Bun.connect({
    hostname,
    port: Number(port),
    socket: {
      data(conn, chunk) {
        if (upgraded) return;
        said += decoder.decode(chunk);
        // A reply is whole once a line has a space after its code: `250 ` ends a multi-line one.
        if (!/^\d{3} [^\n]*\r\n/m.test(said)) return;
        said = '';
        if (stage === 'greeting') {
          stage = 'ehlo';
          conn.write('EHLO probe.test\r\n');
          return;
        }
        if (stage === 'ehlo') {
          stage = 'starttls';
          conn.write('STARTTLS\r\n');
          return;
        }
        upgraded = true;
        const [, tls] = conn.upgradeTLS({
          tls: { rejectUnauthorized: false, serverName: hostname },
          socket: {
            handshake(secure) {
              const peer = secure.getPeerCertificate()?.raw;
              if (peer === undefined) return refuse('the handshake presented no certificate');
              settled = true;
              done.resolve(new Uint8Array(peer));
              secure.end();
            },
            data: () => undefined,
            close: () => refuse('the connection closed during the TLS handshake'),
            end: () => refuse('the peer ended the connection during the TLS handshake'),
            error: (_, error) => refuse(error.message),
          },
        });
        open = tls;
      },
      close: raw(() => refuse('the connection closed')),
      end: raw(() => refuse('the peer ended the connection')),
      error: (_, error) => refuse(error.message),
    },
  });
  open ??= socket;
  if (settled) socket.end();
  try {
    return pem(await done.promise);
  } finally {
    clearTimeout(timer);
  }
}
