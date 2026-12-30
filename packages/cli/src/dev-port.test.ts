import { describe, expect, test } from 'bun:test';
import { devPortFor } from './dev-port';
import { parseArgs } from './parse';
import { SPECS } from './registry';
import type { PortInvalidError } from './serve-env';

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

  // `x dev` on a laptop answered `docker run -e PORT=3000 my-app:latest`.
  test('the fix is where the value is: an env file on a checkout, the container in the image', () => {
    const fixOf = (env: Readonly<Record<string, string>>): string => {
      try {
        devPortFor(args(), env);
      } catch (error) {
        return (error as PortInvalidError).fix;
      }
      return expect.unreachable('it was read');
    };
    expect(fixOf({ PORT: 'abc' })).toStartWith("grep -n '^PORT=' .env*   # ");
    expect(fixOf({ PORT: 'abc', NODE_ENV: 'development' })).toStartWith('grep -n ');
    expect(fixOf({ PORT: 'abc', NODE_ENV: 'production' })).toBe(
      'docker run -e PORT=3000 my-app:latest',
    );
  });
});
