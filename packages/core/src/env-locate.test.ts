// The command a malformed variable's `fix:` names, run: it says which file and line set the value
// and prints none of it. A terminal, a CI log and an agent's transcript all keep what it prints.

import { afterAll, beforeAll, expect, test } from 'bun:test';
// why: Bun has no temp-directory API, and the command under test reads files off a real one.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no temp root of its own.
import { tmpdir } from 'node:os';
// why: Bun has no path-join API.
import { join } from 'node:path';
import { checkEnv, defineEnv, type EnvSchema } from './env';
import { isUltimateError } from './errors';

const SECRET = 'http://user:hunter2@db.example';
let dir = '';
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'env-locate-'));
  await Bun.write(join(dir, '.env.production'), `# set by hand\nHOOK=${SECRET}\nPORT=hunter2\n`);
  await Bun.write(join(dir, '.env.example'), 'OTHER=1\n');
});
afterAll(() => rm(dir, { recursive: true, force: true }));

const run = (fix: string): string => {
  const done = Bun.spawnSync(['sh', '-c', fix], { cwd: dir, timeout: 10_000 });
  expect(done.exitCode).toBe(0);
  return done.stdout.toString();
};

const schema = {
  HOOK: { type: 'url', secret: true, pattern: /^https:/ },
  PORT: { type: 'port' },
} as const satisfies EnvSchema;
const env = { HOOK: SECRET, PORT: 'hunter2', ROLE: 'web' };

test('each finding, and the boot’s one refusal, name the place and never the value', () => {
  const { issues, warnings = [] } = checkEnv(schema, { env });
  expect(warnings.map((one) => run(one.fix))).toEqual(['.env.production:2:HOOK=\n']);
  expect(issues.map((one) => run(one.fix))).toEqual(['.env.production:3:PORT=\n']);
  let refused: unknown;
  try {
    defineEnv(schema, { env, redact: false });
  } catch (error) {
    refused = error;
  }
  const { fix } = isUltimateError(refused) ? refused : expect.unreachable('it booted');
  expect(run(fix)).toBe('.env.production:3:PORT=\n');
});

test('with one dotenv file the file is still named', async () => {
  await rm(join(dir, '.env.example'));
  const [warning] = checkEnv(schema, { env }).warnings ?? [];
  expect(run(warning?.fix ?? '')).toBe('.env.production:2:HOOK=\n');
});
