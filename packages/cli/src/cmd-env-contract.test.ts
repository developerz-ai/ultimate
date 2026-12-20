// `x env --contract` end to end through `envCommand.run`, and its projection: every app key and
// every framework key the config owes is one row, with the role that reads it, and no value is
// ever read into it.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
// why: Bun ships no temp-directory primitive: `mkdtemp`/`rm` build and remove the throwaway roots.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { CURSOR_SECRET_KEY, FRAMEWORK_ENV } from '@ultimat3/core';
import { REQUIRED_BUN } from './app-root';
import { envCommand } from './cmd-env';
import { contractForRole, type EnvContractRow, envContract } from './cmd-env-contract';
import type { CommandContext } from './command';
import type { ExecResult } from './exec';
import { FRAMEWORK_SECRETS } from './framework-env';
import { parseArgs } from './parse';

const SCHEMA = `export const envSchema = {
  DATABASE_URL: { type: 'url', secret: true, description: 'Postgres connection URL' },
  RETRIES: { type: 'integer', default: 3, required: false, description: 'Upstream retry budget' },
  MAILER_KEY: { type: 'string', required: false, requiredIn: ['production'], secret: true },
  QUEUE_TOKEN: { type: 'string', role: 'worker' },
  LOG_LEVEL: { type: 'enum', values: ['info', 'debug'], default: 'info' },
};
export const config = { name: 'fixture' };
`;

let base = '';

const runner = async (command: readonly string[]): Promise<ExecResult> => ({
  command,
  ok: true,
  code: 0,
  stdout: '',
  stderr: '',
  durationMs: 0,
});

const context = (argv: readonly string[], cwd: string, env: Record<string, string> = {}) =>
  ({
    args: parseArgs([...argv], [envCommand.spec]),
    cwd,
    runner,
    env,
    bunVersion: REQUIRED_BUN,
  }) as CommandContext;

const rowsOf = (data: unknown): readonly EnvContractRow[] =>
  (data as { variables: readonly EnvContractRow[] }).variables;

const byKey = (rows: readonly EnvContractRow[], key: string) => rows.find((row) => row.key === key);

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), 'x-env-contract-'));
  await Bun.write(join(base, 'app.config.ts'), SCHEMA);
});

afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('unit · x env --contract', () => {
  test('every declared key, then the framework keys, each with its need and its roles', async () => {
    const result = await envCommand.run(context(['env', '--contract', '--json'], base));
    expect(result.ok).toBe(true);
    const rows = rowsOf(result.data);
    expect(byKey(rows, 'DATABASE_URL')).toMatchObject({
      source: 'app',
      need: 'required',
      roles: 'all',
      secret: true,
    });
    // A default answers an absent key, so nothing has to set it.
    expect(byKey(rows, 'RETRIES')).toMatchObject({ need: 'optional', secret: false });
    expect(byKey(rows, 'LOG_LEVEL')).toMatchObject({ need: 'optional', type: 'enum' });
    expect(byKey(rows, 'MAILER_KEY')).toMatchObject({
      need: 'deployed',
      requiredIn: ['production'],
    });
    expect(byKey(rows, 'QUEUE_TOKEN')).toMatchObject({ need: 'required', roles: ['worker'] });
    expect(byKey(rows, CURSOR_SECRET_KEY)).toMatchObject({
      source: 'framework',
      need: 'deployed',
      requiredIn: ['staging', 'production'],
      roles: 'all',
      secret: true,
    });
    // `pwa.push` is off in this config, so the VAPID pair is owed by no deploy of it: still read
    // (core's FRAMEWORK_ENV lists it), never required.
    expect(rows.filter((row) => row.key.includes('VAPID')).map((row) => row.need)).toEqual([
      'optional',
      'optional',
    ]);
    // The rest of the framework's deploy contract, each with the package that reads it.
    expect(byKey(rows, 'NATS_URL')).toMatchObject({ need: 'optional', owner: 'realtime' });
    expect(byKey(rows, 'S3_SECRET_ACCESS_KEY')).toMatchObject({ secret: true, owner: 'storage' });
    // Internal and host names are no contract: nothing a deploy sets.
    expect(byKey(rows, 'ULTIMATE_TEST_SEED')).toBeUndefined();
    expect(byKey(rows, 'HOME')).toBeUndefined();
    // One key, one row.
    expect(new Set(rows.map((row) => row.key)).size).toBe(rows.length);
    expect(result.lines?.length).toBe(rows.length);
  });

  test('--role narrows it to what that role reads', async () => {
    const worker = rowsOf(
      (await envCommand.run(context(['env', '--contract', '--role', 'worker'], base))).data,
    );
    const web = rowsOf(
      (await envCommand.run(context(['env', '--contract', '--role', 'web'], base))).data,
    );
    expect(byKey(worker, 'QUEUE_TOKEN')).toBeDefined();
    expect(byKey(web, 'QUEUE_TOKEN')).toBeUndefined();
    expect(byKey(web, 'DATABASE_URL')).toBeDefined();
  });

  test('no value is read into it: a set secret never appears in the report', async () => {
    const dsn = 'postgres://app:hunter2-contract@db.internal/app';
    const result = await envCommand.run(
      context(['env', '--contract', '--json'], base, { DATABASE_URL: dsn }),
    );
    expect(JSON.stringify(result)).not.toContain('hunter2-contract');
  });

  test('every framework key the config can owe is a row — a new one cannot be left out', () => {
    const rows = envContract({}, { push: true });
    const owed = rows.filter((row) => row.need === 'deployed').map((row) => row.key);
    expect(owed).toEqual(FRAMEWORK_SECRETS.map((secret) => secret.key));
    const contract = FRAMEWORK_ENV.filter((entry) => entry.use === 'contract' && !entry.prefix);
    const keys = new Set(rows.map((row) => row.key));
    expect(contract.filter((entry) => !keys.has(entry.name))).toEqual([]);
  });

  test('an app key that shadows a framework key is one row, the app’s', () => {
    const rows = envContract(
      { [CURSOR_SECRET_KEY]: { type: 'string', secret: true } },
      { push: false },
    );
    expect(rows.filter((row) => row.key === CURSOR_SECRET_KEY)).toEqual([
      expect.objectContaining({ source: 'app', need: 'required' }),
    ]);
  });

  test('an app row never loosens a framework key: its secrecy, its need and its roles survive', () => {
    const rows = envContract(
      {
        // Undeclared `secret`: the framework's storage credential, and a name core redacts.
        S3_SECRET_ACCESS_KEY: { type: 'string', required: false },
        // Optional and worker-only, though every role refuses to boot deployed without it.
        [CURSOR_SECRET_KEY]: { type: 'string', required: false, role: 'worker' },
        // An app-only key whose name core masks in every log line.
        PAYMENTS_API_TOKEN: { type: 'string' },
      },
      { push: false },
    );
    expect(byKey(rows, 'S3_SECRET_ACCESS_KEY')).toMatchObject({
      source: 'app',
      secret: true,
      owner: 'storage',
    });
    expect(byKey(rows, 'PAYMENTS_API_TOKEN')).toMatchObject({ source: 'app', secret: true });
    expect(byKey(rows, CURSOR_SECRET_KEY)).toMatchObject({
      source: 'app',
      need: 'deployed',
      requiredIn: ['staging', 'production'],
      roles: 'all',
      secret: true,
    });
    expect(contractForRole(rows, 'web').map((row) => row.key)).toContain(CURSOR_SECRET_KEY);
    // A stronger app need stays: required everywhere is more than required when deployed.
    const strict = envContract({ [CURSOR_SECRET_KEY]: { type: 'string' } }, { push: false });
    expect(byKey(strict, CURSOR_SECRET_KEY)).toMatchObject({ need: 'required' });
    // An app `requiredIn` joins the framework's environments rather than replacing them.
    const dev = envContract(
      { [CURSOR_SECRET_KEY]: { type: 'string', required: false, requiredIn: ['development'] } },
      { push: false },
    );
    expect(byKey(dev, CURSOR_SECRET_KEY)?.requiredIn).toEqual([
      'development',
      'staging',
      'production',
    ]);
  });

  test('contractForRole keeps the all-role rows and the named role’s', () => {
    const rows = envContract({ A: { type: 'string', role: ['sync', 'web'] } }, { push: false });
    expect(contractForRole(rows, 'sync').map((row) => row.key)).toContain('A');
    expect(contractForRole(rows, 'migrate').map((row) => row.key)).not.toContain('A');
  });

  test('a flag that would change nothing is X_CLI_BAD_FLAG, never ignored', async () => {
    for (const argv of [
      ['env', '--role', 'worker'],
      ['env', '--contract', '--role', 'wroker'],
    ]) {
      const error = await envCommand.run(context(argv, base)).catch((caught: unknown) => caught);
      expect((error as { code?: string }).code).toBe('X_CLI_BAD_FLAG');
    }
    // `example` reads no --contract: the parser refuses it before anything runs.
    expect(() => parseArgs(['env', 'example', '--contract'], [envCommand.spec])).toThrow(
      expect.objectContaining({ code: 'X_CLI_BAD_FLAG' }),
    );
  });
});
