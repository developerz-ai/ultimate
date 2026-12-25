import { describe, expect, test } from 'bun:test';
import { isPortBound } from './dev-lock';
import { claimDevPort, DEV_PORT_ENV, devPortFor, keptDevPort } from './dev-port';
import { parseArgs } from './parse';
import { SPECS } from './registry';

const args = (...argv: string[]) => parseArgs(['dev', ...argv], SPECS);

// Row i: the flag's `default: '3000'` always won, so `PORT` in `.env.development` was never read.
describe('unit · x dev binds --port, then PORT, then 3000', () => {
  test('PORT from the environment is used when no flag is given', () => {
    expect(devPortFor(args(), { PORT: '4100' })).toBe(4100);
  });

  test('--port wins over PORT, and nothing at all is 3000', () => {
    expect(devPortFor(args('--port', '5000'), { PORT: '4100' })).toBe(5000);
    expect(devPortFor(args(), {})).toBe(3000);
  });

  test('a PORT that is not a port is refused, never half-read', () => {
    expect(() => devPortFor(args(), { PORT: '80abc' })).toThrow(
      expect.objectContaining({ code: 'X_PORT_INVALID' }),
    );
  });
});

// #1893: `x dev` checked its port at the start of a boot and bound it seconds later.
describe('unit · claimDevPort, asked right before the bind', () => {
  const listening = (port = 0) =>
    Bun.serve({ port, hostname: 'localhost', fetch: () => new Response('somebody else') });

  test('a port taken while the next child boots is waited for, and comes back', async () => {
    const other = listening();
    const port = Number(other.port);
    const answers: boolean[] = [];
    const bound = (asked: number, hostname: string): boolean => {
      // Let go between the second look and the third.
      if (answers.length === 2) void other.stop(true);
      answers.push(isPortBound(asked, hostname));
      return answers.at(-1) === true;
    };
    expect(await claimDevPort(port, 'localhost', 5_000, bound)).toBe(port);
    expect(answers).toEqual([true, true, false]);
    const next = listening(port);
    expect(next.port).toBe(port);
    await next.stop(true);
  });

  test('one that stays taken is X_PORT_IN_USE naming the port, and one just typed is not waited for', async () => {
    const other = listening();
    const port = Number(other.port);
    for (const waitMs of [0, 200]) {
      const refusal = await claimDevPort(port, 'localhost', waitMs).catch(
        (error: unknown) => error,
      );
      expect(refusal).toMatchObject({ code: 'X_PORT_IN_USE' });
      expect((refusal as { cause: string }).cause).toContain(String(port));
    }
    await other.stop(true);
  });

  test('0 is nobody’s to hold: the bind asks the kernel', async () => {
    expect(await claimDevPort(0, 'localhost', 0)).toBe(0);
  });

  test('the kept port is one the child asked for: 0 asks for any, and garbage is none', () => {
    const env = { [DEV_PORT_ENV]: '40681' };
    expect(keptDevPort(0, env)).toBe(40_681);
    expect(keptDevPort(40_681, env)).toBe(40_681);
    expect(keptDevPort(3000, env)).toBeUndefined();
    for (const said of [undefined, '', '0', 'x', '-1', '1.5'])
      expect(keptDevPort(0, { [DEV_PORT_ENV]: said })).toBeUndefined();
  });
});
