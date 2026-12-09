// The selection seam: a credential picks its transport, two credentials are refused, and no
// credential catches in memory. These are the only tests that prove the shipped transports are
// reachable from a boot at all — everything else in the package tests them once constructed.

import { describe, expect, test } from 'bun:test';
import { UltimateError } from '@ultimat3/core';
import type { MailDriver, MailMessage, MemoryMailDriver } from './driver';
import { isMemoryDriver, memoryMailDriver } from './driver';
import { MAIL_ENV_KEYS, selectMailDriver } from './driver-env';
import { driverUnavailable } from './errors';
import { RETAIN_MIME_CEILING_BYTES } from './retain-mime';

const FROM = 'Postly <no-reply@postly.test>';
const SMTP_URL = 'smtps://user:pass@mail.postly.test:465';

/** The thrown error itself, so a test can assert on `code`, `cause` and `fix` together. */
const thrown = (run: () => unknown): UltimateError => {
  try {
    run();
  } catch (error) {
    if (error instanceof UltimateError) return error;
  }
  // `expect.unreachable` fails through the runner, so the caller sees its own assertion rather
  // than a stack from inside this helper — and a bare throw here would carry no code and no fix.
  return expect.unreachable('expected selectMailDriver to refuse with an UltimateError');
};

/** Every `MemoryMailDriver` member, optional and removable, so a case can drop exactly one. */
type MemoryMembers = { -readonly [K in keyof MemoryMailDriver]?: MemoryMailDriver[K] };

/**
 * A driver that answers to `memory` and holds exactly the members a case grants it. The refusal
 * it sends is coded like any other driver refusal: nothing calls it, and a bare `Error` here would
 * still be the one shape this package forbids.
 */
function memoryLike(members: MemoryMembers): MailDriver {
  const driver: MailDriver & MemoryMembers = {
    name: 'memory',
    send: () =>
      Promise.reject(driverUnavailable('a look-alike driver in this test cannot deliver')),
    ...members,
  };
  return driver;
}

/**
 * What a send answers against a server that accepts the socket and never greets: the read deadline
 * is the only thing that can end it, so its text proves which `timeoutMs` the driver was built with.
 */
async function silentServerRefusal(env: Record<string, string>): Promise<UltimateError> {
  const server = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: { data: () => undefined },
  });
  try {
    const { driver } = selectMailDriver({
      SMTP_URL: `smtp://127.0.0.1:${server.port}`,
      MAIL_FROM: FROM,
      ...env,
    });
    const refusal: unknown = await driver
      .send({
        to: ['ada@example.test'],
        subject: 'Hello',
        html: '<p>Hello</p>',
        text: 'Hello',
        mailId: 'welcome',
        locale: 'en',
        tz: 'UTC',
      })
      .catch((error: unknown) => error);
    if (refusal instanceof UltimateError) return refusal;
    return expect.unreachable('expected the send to be refused with an UltimateError');
  } finally {
    server.stop(true);
  }
}

describe('selectMailDriver', () => {
  test('SMTP_URL selects the smtp transport', () => {
    const selection = selectMailDriver({ SMTP_URL, MAIL_FROM: FROM });
    expect(selection.driver.name).toBe('smtp');
    expect(selection.detail).toBe('SMTP_URL');
    expect(isMemoryDriver(selection.driver)).toBe(false);
  });

  test('RESEND_API_KEY selects the resend transport', () => {
    const selection = selectMailDriver({ RESEND_API_KEY: 're_test_key', MAIL_FROM: FROM });
    expect(selection.driver.name).toBe('resend');
    expect(selection.detail).toBe('RESEND_API_KEY');
  });

  test('no credential catches in memory and says how to deliver', () => {
    const selection = selectMailDriver({});
    expect(isMemoryDriver(selection.driver)).toBe(true);
    expect(selection.detail).toContain('SMTP_URL');
    expect(selection.detail).toContain('RESEND_API_KEY');
  });

  // A blank value in a `.env` file is the same as an unset one everywhere else in the framework;
  // treating it as a credential would build a transport out of an empty string.
  test('a blank credential is an unset one', () => {
    expect(isMemoryDriver(selectMailDriver({ SMTP_URL: '   ' }).driver)).toBe(true);
    expect(isMemoryDriver(selectMailDriver({ RESEND_API_KEY: '' }).driver)).toBe(true);
  });

  test('both credentials are refused rather than one silently winning', () => {
    const error = thrown(() =>
      selectMailDriver({ SMTP_URL, RESEND_API_KEY: 're_test_key', MAIL_FROM: FROM }),
    );
    expect(error.code).toBe('X_CONFIG_INVALID');
    expect(error.cause).toContain('SMTP_URL and RESEND_API_KEY are both set');
    expect(error.fix).toStartWith("sed -i.bak '/^RESEND_API_KEY=/d' .env.production");
  });

  test('a transport without MAIL_FROM names the missing key, not the driver internals', () => {
    const error = thrown(() => selectMailDriver({ SMTP_URL }));
    expect(error.code).toBe('X_CONFIG_INVALID');
    expect(error.cause).toContain('MAIL_FROM is unset');
    expect(error.fix).toContain('MAIL_FROM=');
  });

  test('resend without MAIL_FROM is refused the same way', () => {
    const error = thrown(() => selectMailDriver({ RESEND_API_KEY: 're_test_key' }));
    expect(error.cause).toContain('MAIL_FROM is unset');
    expect(error.cause).toContain('RESEND_API_KEY');
  });

  test('MAIL_POOL_SIZE reaches the smtp driver', () => {
    expect(selectMailDriver({ SMTP_URL, MAIL_FROM: FROM, MAIL_POOL_SIZE: '2' }).driver.name).toBe(
      'smtp',
    );
  });

  test.each([['nope'], ['0'], ['2.5'], ['-1']])(
    'MAIL_POOL_SIZE=%p is refused at the env boundary',
    (raw) => {
      const error = thrown(() =>
        selectMailDriver({ SMTP_URL, MAIL_FROM: FROM, MAIL_POOL_SIZE: raw }),
      );
      expect(error.code).toBe('X_CONFIG_INVALID');
      expect(error.cause).toContain('MAIL_POOL_SIZE');
      // The operator set a string in a file; a cause reading "poolSize: NaN" names nothing they own.
      expect(error.cause).not.toContain('NaN');
    },
  );

  test('MAIL_TIMEOUT_MS is the deadline the smtp driver reads under', async () => {
    // The same timer bounds the dial and the first read. 25ms loses the race to TCP setup on a
    // loaded gate and the refusal becomes the connect-stage TLS probe, not the deadline under test.
    const error = await silentServerRefusal({ MAIL_TIMEOUT_MS: '1000' });
    expect(error.code).toBe('X_MAIL_SEND_FAILED');
    expect(error.cause).toContain('sent nothing for 1000ms');
  });

  // The refusal an operator reads when the deadline is too short has to name the key that raises it.
  test('an expired deadline names MAIL_TIMEOUT_MS as the fix', async () => {
    const error = await silentServerRefusal({ MAIL_TIMEOUT_MS: '1000' });
    expect(error.fix).toStartWith('MAIL_TIMEOUT_MS=60000');
  });

  // `Number('  ')` is 0: read raw, an empty line in an env file would be a refused zero deadline.
  test('a blank MAIL_TIMEOUT_MS is unset, not a zero deadline', () => {
    const env = { SMTP_URL, MAIL_FROM: FROM, MAIL_TIMEOUT_MS: '  ' };
    expect(selectMailDriver(env).driver.name).toBe('smtp');
  });

  // 2147483648 is a whole number `setTimeout` cannot hold: it overflows to 1ms, so the value meant
  // as "wait longer" fails every read at once.
  test.each([['nope'], ['0'], ['2.5'], ['-1'], ['2147483648']])(
    'MAIL_TIMEOUT_MS=%p is refused at the env boundary',
    (raw) => {
      const error = thrown(() =>
        selectMailDriver({ SMTP_URL, MAIL_FROM: FROM, MAIL_TIMEOUT_MS: raw }),
      );
      expect(error.code).toBe('X_CONFIG_INVALID');
      expect(error.cause).toContain('MAIL_TIMEOUT_MS');
      expect(error.cause).not.toContain('NaN');
      expect(error.fix).toStartWith('MAIL_TIMEOUT_MS=60000');
    },
  );

  test('the largest deadline a timer can hold is accepted', () => {
    const env = { SMTP_URL, MAIL_FROM: FROM, MAIL_TIMEOUT_MS: '2147483647' };
    expect(selectMailDriver(env).driver.name).toBe('smtp');
  });

  // The keys are documented in the wiki and read by the CLI's service resolution. A key added
  // here without being added there is a key nothing tells an operator about.
  test('the read keys are exactly the declared ones', () => {
    expect([...MAIL_ENV_KEYS]).toEqual([
      'SMTP_URL',
      'RESEND_API_KEY',
      'MAIL_FROM',
      'MAIL_POOL_SIZE',
      'MAIL_TIMEOUT_MS',
      'SES_REGION',
      'SES_ACCESS_KEY_ID',
      'SES_SECRET_ACCESS_KEY',
      'SES_SESSION_TOKEN',
      'SES_ENDPOINT',
      'SES_CONFIGURATION_SET',
    ]);
  });

  test('a bad SMTP_URL still fails at selection, not at first send', () => {
    expect(thrown(() => selectMailDriver({ SMTP_URL: 'https://nope', MAIL_FROM: FROM })).code).toBe(
      'X_CONFIG_INVALID',
    );
  });
});

/**
 * The highest-severity thing this file guards. With no credential the selection used to answer the
 * MEMORY driver in every environment, so a deployment that configured no transport reported
 * `accepted` for mail that never left the process: password resets, receipts and invitations all
 * "sent", none delivered, no error anywhere. Outside development the driver now refuses on the
 * send that needs it.
 */
describe('a deployment with no mail credential', () => {
  const message: MailMessage = {
    mailId: 'reset-password',
    to: ['ada@example.test'],
    subject: 'Reset your password',
    html: '<p>reset</p>',
    text: 'reset',
    locale: 'en',
    tz: 'UTC',
  };

  const refusal = async (env: Record<string, string>): Promise<UltimateError> => {
    const selection = selectMailDriver(env);
    expect(isMemoryDriver(selection.driver)).toBe(false);
    const failure = await selection.driver.send(message).then(
      (result): unknown => result,
      (error: unknown) => error,
    );
    if (failure instanceof UltimateError) return failure;
    return expect.unreachable('expected the send to be refused, not accepted');
  };

  test.each(['development', 'test'])('%s still catches in memory', (environment) => {
    expect(isMemoryDriver(selectMailDriver({ ULTIMATE_ENV: environment }).driver)).toBe(true);
  });

  test.each(['staging', 'production'])(
    '%s refuses the send instead of reporting accepted',
    async (environment) => {
      const error = await refusal({ ULTIMATE_ENV: environment });
      expect(error.code).toBe('X_MAIL_CREDENTIAL_MISSING');
      expect(error.cause).toContain(environment);
      // The two variables an operator can actually set, in the fix, not in prose somewhere else.
      expect(error.fix).toContain('SMTP_URL');
      expect(error.fix).toContain('RESEND_API_KEY');
    },
  );

  // The env the shipped artifact actually boots with: `docker/Dockerfile` sets `NODE_ENV=production`
  // and nothing sets `ULTIMATE_ENV`. A refusal that only armed on `ULTIMATE_ENV` would have left
  // every container this framework builds on the memory driver, which is the whole bug.
  test('the shipped image environment arms it: NODE_ENV=production, no ULTIMATE_ENV', async () => {
    expect((await refusal({ NODE_ENV: 'production' })).code).toBe('X_MAIL_CREDENTIAL_MISSING');
  });

  // A blank credential is an unset one everywhere else in this file; it must not become a transport
  // here either, and it must not fall back to the silent memory driver in production.
  test('a blank credential in production is refused, not caught', async () => {
    expect((await refusal({ ULTIMATE_ENV: 'production', SMTP_URL: '  ' })).code).toBe(
      'X_MAIL_CREDENTIAL_MISSING',
    );
  });

  test('the boot line names both keys and never a credential', () => {
    const detail = selectMailDriver({ ULTIMATE_ENV: 'production' }).detail;
    expect(detail).toContain('SMTP_URL');
    expect(detail).toContain('RESEND_API_KEY');
    expect(detail).toContain('production');
  });
});

describe('isMemoryDriver', () => {
  // The guard decides whether a host reads `outbox()`. Narrowing on the name alone would let a
  // transport that happens to be called "memory" reach a method it does not have.
  test('a look-alike without an outbox is not a memory driver', () => {
    expect(isMemoryDriver(memoryLike({}))).toBe(false);
  });

  // The predicate promises the whole `MemoryMailDriver` interface, so it has to check the whole
  // interface: `outbox()` is what the `/_x` panel reaches first, not all it reaches. A partial
  // look-alike that passed here would type-check its way into `sent`, `lastTo()` and `clear()`.
  test('a look-alike with an outbox and nothing else is refused', () => {
    expect(isMemoryDriver(memoryLike({ outbox: () => [] }))).toBe(false);
  });

  test.each(['sent', 'outbox', 'lastTo', 'clear'] as const)(
    'a memory driver missing only %s is refused',
    (missing) => {
      const members: MemoryMembers = { ...memoryMailDriver() };
      delete members[missing];
      expect(isMemoryDriver(memoryLike(members))).toBe(false);
    },
  );

  test('the real one is', () => {
    expect(isMemoryDriver(memoryMailDriver())).toBe(true);
  });
});

/**
 * The greeting and EHLO of a server that offers no STARTTLS, and nothing more — the conversation
 * under test stops there on purpose. `Bun.listen` on loopback is allowed: the sealed test network
 * covers `fetch` only, and a transport that has only ever met a fake stream has not been proven
 * to dial anything.
 */
function startPlaintextSmtp(): {
  readonly port: number;
  readonly commands: string[];
  stop(): void;
} {
  const commands: string[] = [];
  const decoder = new TextDecoder();
  const buffers = new Map<unknown, string>();
  const listener = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open(socket) {
        buffers.set(socket, '');
        socket.write('220 local.test ESMTP\r\n');
      },
      close(socket) {
        buffers.delete(socket);
      },
      data(socket, chunk) {
        let buffer = (buffers.get(socket) ?? '') + decoder.decode(chunk);
        for (;;) {
          const eol = buffer.indexOf('\r\n');
          if (eol === -1) break;
          const line = buffer.slice(0, eol);
          buffer = buffer.slice(eol + 2);
          commands.push(line);
          // No STARTTLS in the capability list: the driver must refuse rather than downgrade.
          if (line.startsWith('EHLO')) socket.write('250-local.test\r\n250 SIZE 20000000\r\n');
          else if (line === 'QUIT') {
            socket.write('221 2.0.0 Bye\r\n');
            socket.end();
          } else socket.write('502 5.5.2 Command not implemented\r\n');
        }
        buffers.set(socket, buffer);
      },
    },
  });
  return { port: listener.port, commands, stop: () => listener.stop(true) };
}

// The proof that the selection is a transport and not a shape: it opens a socket to the address
// the env key named and speaks SMTP on it. Nothing else in the package covers env → the wire.
test('the env-selected transport dials for real and refuses to send in the clear', async () => {
  const server = startPlaintextSmtp();
  try {
    const selection = selectMailDriver({
      SMTP_URL: `smtp://127.0.0.1:${server.port}`,
      MAIL_FROM: FROM,
    });
    expect(selection.driver.name).toBe('smtp');

    const failure = await selection.driver
      .send({
        mailId: 'welcome',
        to: ['ada@example.test'],
        subject: 'Welcome',
        html: '<p>hi</p>',
        text: 'hi',
        locale: 'en',
        tz: 'UTC',
      })
      .then(
        () => undefined,
        (error: unknown) => error as { code?: string; fix?: string },
      );

    // It got far enough to greet the server and read its capabilities — a driver that never
    // connected could not have produced this command list.
    expect(server.commands.some((line) => line.startsWith('EHLO'))).toBe(true);
    expect(failure?.code).toBe('X_MAIL_SEND_FAILED');
    // The fix names the env key the operator set, which is the thing they can actually change.
    expect(failure?.fix).toContain('SMTP_URL');
    expect(failure?.fix).toContain('smtps://');
  } finally {
    server.stop();
  }
});

describe('selectMailDriver — SES', () => {
  const SES = {
    SES_REGION: 'eu-west-1',
    SES_ACCESS_KEY_ID: 'AKIDEXAMPLE',
    SES_SECRET_ACCESS_KEY: 'ses-test-secret',
    MAIL_FROM: FROM,
  };

  test('SES_REGION selects the ses transport', () => {
    const selection = selectMailDriver(SES);
    expect(selection.driver.name).toBe('ses');
    expect(selection.detail).toBe('SES_REGION');
  });

  test('a missing key half is refused at selection, naming the variable', () => {
    const error = thrown(() => selectMailDriver({ ...SES, SES_SECRET_ACCESS_KEY: ' ' }));
    expect(error.code).toBe('X_ENV_MISSING');
    expect(error.cause).toContain('SES_SECRET_ACCESS_KEY');
    expect(error.cause).not.toContain('AKIDEXAMPLE');
  });

  test('without MAIL_FROM it is refused the way the others are', () => {
    const { MAIL_FROM: _from, ...rest } = SES;
    expect(thrown(() => selectMailDriver(rest)).cause).toContain('SES_REGION');
  });

  test('SES beside another transport is refused, naming every selecting key', () => {
    const error = thrown(() => selectMailDriver({ ...SES, SMTP_URL, RESEND_API_KEY: 're_x' }));
    expect(error.code).toBe('X_CONFIG_INVALID');
    expect(error.cause).toContain('SMTP_URL and RESEND_API_KEY and SES_REGION are all set');
    expect(error.meta).toMatchObject({ selected: ['SMTP_URL', 'RESEND_API_KEY', 'SES_REGION'] });
  });

  test('retainMime reaches SES and SMTP, and is refused for resend rather than ignored', () => {
    const retainMime = { maxBytes: 1024 };
    expect(selectMailDriver(SES, { retainMime }).driver.name).toBe('ses');
    expect(selectMailDriver({ SMTP_URL, MAIL_FROM: FROM }, { retainMime }).driver.name).toBe(
      'smtp',
    );
    const error = thrown(() =>
      selectMailDriver({ RESEND_API_KEY: 're_x', MAIL_FROM: FROM }, { retainMime }),
    );
    expect(error.code).toBe('X_CONFIG_INVALID');
    expect(error.cause).toContain('retainMime');
  });

  test('a bad retainMime cap is refused at selection, not at the first send', () => {
    expect(thrown(() => selectMailDriver(SES, { retainMime: { maxBytes: 0 } })).code).toBe(
      'X_INVARIANT',
    );
  });
});

describe('selectMailDriver — the retention ceiling is one verdict, whatever transport env selects', () => {
  const ABOVE = { retainMime: { maxBytes: RETAIN_MIME_CEILING_BYTES + 1 } };
  const SES_ENV = {
    SES_REGION: 'eu-west-1',
    SES_ACCESS_KEY_ID: 'AKIDEXAMPLE',
    SES_SECRET_ACCESS_KEY: 'secret',
    MAIL_FROM: FROM,
  };

  // The cap was checked only where SMTP or SES is BUILT, so with neither selected a cap above the
  // ceiling booted — and the same options refused the boot the day `SMTP_URL` was set.
  test('a cap above the ceiling is refused with no transport env, with SMTP, and with SES', () => {
    for (const env of [
      { ULTIMATE_ENV: 'development' },
      { ULTIMATE_ENV: 'production' },
      { SMTP_URL, MAIL_FROM: FROM },
      SES_ENV,
    ]) {
      const error = thrown(() => selectMailDriver(env, ABOVE));
      expect(error.code).toBe('X_CONFIG_INVALID');
      expect(error.cause).toContain(`above the ${RETAIN_MIME_CEILING_BYTES}-byte ceiling`);
    }
  });

  test('before Resend’s own refusal, too: the cap is judged first', () => {
    const error = thrown(() =>
      selectMailDriver({ RESEND_API_KEY: 're_x', MAIL_FROM: FROM }, ABOVE),
    );
    expect(error.cause).toContain('ceiling');
  });

  // A caller that read the option from a file of its own names it, so the refusal points at the
  // line to edit: `@ultimat3/cli`'s boot passes `mail.retainMime` for `app.config.ts`.
  test('the refusal names the key the caller says the option came from', () => {
    const error = thrown(() =>
      selectMailDriver({}, { ...ABOVE, retainMimeKey: 'mail.retainMime' }),
    );
    expect(error.cause).toContain('mail.retainMime.maxBytes is');
    expect(error.fix).toContain('mail.retainMime: { maxBytes:');
    expect(thrown(() => selectMailDriver({}, ABOVE)).cause).toContain(' retainMime.maxBytes is');
  });

  test('at the ceiling it is accepted, on every branch', () => {
    const at = { retainMime: { maxBytes: RETAIN_MIME_CEILING_BYTES } };
    expect(selectMailDriver({ ULTIMATE_ENV: 'development' }, at).driver).toBeDefined();
    expect(selectMailDriver(SES_ENV, at).driver.name).toBe('ses');
  });
});
