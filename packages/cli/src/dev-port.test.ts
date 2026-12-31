import { describe, expect, test } from 'bun:test';
// why: Bun has no mkdtemp or recursive remove, no tmpdir() and no path-join primitive.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

  test('what was pasted into it by mistake is printed by neither the refusal nor its fix', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'x-dev-port-'));
    try {
      await Bun.write(join(dir, '.env.local'), 'A=1\nPORT=not-for-a-log\n');
      const refused = await Promise.try(() => devPortFor(args(), { PORT: 'not-for-a-log' })).catch(
        (error: unknown) => error as PortInvalidError,
      );
      if (typeof refused === 'number') expect.unreachable('it was read');
      else {
        expect(JSON.stringify({ ...refused, message: refused.message })).not.toContain('for-a-log');
        const found = Bun.spawnSync(['sh', '-c', refused.fix], { cwd: dir, timeout: 10_000 });
        expect(found.stdout.toString()).toBe('.env.local:2:PORT=\n');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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
    expect(fixOf({ PORT: 'abc' })).toStartWith("grep -Hno -e '^PORT=' .env*   # ");
    expect(fixOf({ PORT: 'abc', NODE_ENV: 'development' })).toStartWith('grep -Hno ');
    expect(fixOf({ PORT: 'abc', NODE_ENV: 'production' })).toBe(
      'docker run -e PORT=3000 my-app:latest',
    );
  });
});
