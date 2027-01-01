// `x token`, driven through the command with an in-memory store handed in: what `create` stores
// and prints (the plaintext once per render, never in the summary), that `list` carries no secret,
// that `revoke` is idempotent, and that every refusal lands before a store is opened.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun has no mkdtemp, and Bun.write is async in this synchronous fixture helper.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import { memoryAuthAdapter, verifyApiKey } from '@ultimat3/auth';
import { frozenClock } from '@ultimat3/core';
import { REQUIRED_BUN } from './app-root';
import { tokenCommandOver } from './cmd-token';
import type { CommandContext } from './command';
import { exec } from './exec';
import { renderHuman, renderJson } from './output';
import { parseArgs } from './parse';
import { SPECS } from './registry';

const madeDirs: string[] = [];
afterAll(() => {
  for (const dir of madeDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const appRoot = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'x-token-'));
  madeDirs.push(dir);
  writeFileSync(join(dir, 'app.config.ts'), "export const config = { name: 'fixture' };\n");
  return dir;
};

const ctxFor = (
  cwd: string,
  argv: readonly string[],
  env: Readonly<Record<string, string>> = {},
): CommandContext => ({
  args: parseArgs(argv, SPECS),
  cwd,
  runner: exec,
  env,
  bunVersion: REQUIRED_BUN,
});

const clock = frozenClock('2031-01-02T03:04:05Z');

/** One store for the file's tests, and a count of how often the command opened it. */
const fixture = () => {
  const adapter = memoryAuthAdapter();
  const opened = { count: 0, closed: 0 };
  const command = tokenCommandOver(async () => {
    opened.count += 1;
    return {
      store: adapter,
      close: async () => {
        opened.closed += 1;
      },
    };
  }, clock);
  return { adapter, opened, command };
};

const occurrences = (text: string, needle: string): number => text.split(needle).length - 1;

describe('unit · x token create', () => {
  test('stores a key that verifies with exactly the named scopes, and closes the store', async () => {
    const { adapter, opened, command } = fixture();
    const result = await command.run(
      ctxFor(appRoot(), ['token', 'create', '--scopes', 'post:read,post:write', '--days', '30']),
    );
    expect(result.ok).toBe(true);
    const token = (result.data as { token: string }).token;
    const verified = await verifyApiKey(adapter, token, clock);
    expect([...verified.record.scopes]).toEqual(['post:read', 'post:write']);
    expect(verified.record.expiresAt?.toISOString()).toBe('2031-02-01T03:04:05.000Z');
    expect(opened).toEqual({ count: 1, closed: 1 });
  });

  test('prints the plaintext once in each render, and never in the summary', async () => {
    const { command } = fixture();
    const result = await command.run(ctxFor(appRoot(), ['token', 'create', '--scopes', 'a:b']));
    const token = (result.data as { token: string }).token;
    expect(token.startsWith('ult_dev_')).toBe(true);
    expect(result.summary).not.toContain(token);
    expect(occurrences(renderHuman(result), token)).toBe(1);
    expect(occurrences(renderJson(result), token)).toBe(1);
  });

  test('the label defaults to the environment the command runs in, never dev in production', async () => {
    const { command } = fixture();
    const labelIn = async (env: Readonly<Record<string, string>>, argv: readonly string[] = []) => {
      const result = await command.run(
        ctxFor(appRoot(), ['token', 'create', '--scopes', 'a:b', ...argv], env),
      );
      return (result.data as { token: string }).token.split('_')[1];
    };
    expect(await labelIn({ ULTIMATE_ENV: 'production' })).toBe('prod');
    expect(await labelIn({ NODE_ENV: 'production' })).toBe('prod');
    // An environment that cannot be read is the most dangerous one it could be.
    expect(await labelIn({ ULTIMATE_ENV: 'prodution' })).toBe('prod');
    expect(await labelIn({ ULTIMATE_ENV: 'staging' })).toBe('stage');
    expect(await labelIn({ ULTIMATE_ENV: 'test' })).toBe('dev');
    expect(await labelIn({})).toBe('dev');
    // Said out loud, the flag still wins.
    expect(await labelIn({ ULTIMATE_ENV: 'production' }, ['--env', 'stage'])).toBe('stage');
  });

  test('an owner in another org is warned about: that token is refused from its first use', async () => {
    const { adapter, command } = fixture();
    const user = (id: string, orgId: string | null) =>
      adapter.createUser({
        id,
        email: `${id}@example.com`,
        passwordHash: null,
        orgId,
        roles: [],
        createdAt: clock.now(),
      });
    await user('here', 'org-1');
    await user('there', 'org-2');
    await user('nowhere', null);
    const create = async (...argv: string[]) => {
      const result = await command.run(
        ctxFor(appRoot(), ['token', 'create', '--scopes', 'a:b', ...argv]),
      );
      const data = result.data as { token: string; warnings?: string[] };
      const works = await verifyApiKey(adapter, data.token, clock).then(
        () => true,
        () => false,
      );
      return { works, warnings: data.warnings ?? [], human: renderHuman(result) };
    };
    const refused = await create('--user', 'there', '--org', 'org-1');
    expect(refused.works).toBe(false);
    expect(refused.warnings).toEqual([
      'user there is in org org-2, not in org-1: this token is refused until they are in org-1, unless the app gives apiKeyResolver a memberOf that says they are',
    ]);
    expect(refused.human).toContain(`! ${refused.warnings[0]}`);
    // Said of no token that works: an owner in the org, in none yet, and a key without both.
    for (const argv of [
      ['--user', 'here', '--org', 'org-1'],
      ['--user', 'nowhere', '--org', 'org-1'],
      ['--user', 'there'],
      ['--org', 'org-1'],
    ]) {
      const { works, warnings } = await create(...argv);
      expect({ argv, works, warnings }).toEqual({ argv, works: true, warnings: [] });
    }
  });

  test('--user takes the address a person knows, and the token acts in their org', async () => {
    const { adapter, opened, command } = fixture();
    await adapter.createUser({
      id: 'ada',
      email: 'ada@example.com',
      passwordHash: null,
      orgId: 'org-1',
      roles: [],
      createdAt: clock.now(),
    });
    const ownerOf = async (...argv: string[]) => {
      const result = await command.run(
        ctxFor(appRoot(), ['token', 'create', '--scopes', 'a:b', ...argv]),
      );
      const { record } = await verifyApiKey(
        adapter,
        (result.data as { token: string }).token,
        clock,
      );
      return { userId: record.userId, orgId: record.orgId };
    };
    const mine = { userId: 'ada', orgId: 'org-1' };
    expect(await ownerOf('--user', ' Ada@Example.com')).toEqual(mine);
    expect(await ownerOf('--user', 'ada')).toEqual(mine);
    expect(await ownerOf('--org', 'org-2')).toEqual({ userId: null, orgId: 'org-2' });
    // An address is looked up, so a wrong one is refused here and stores nothing.
    const before = (await adapter.listApiKeys('ada')).length;
    await expect(ownerOf('--user', 'nobody@example.com')).rejects.toBeUltimateError(
      'X_CLI_BAD_FLAG',
    );
    expect((await adapter.listApiKeys('ada')).length).toBe(before);
    expect(opened.closed).toBe(opened.count);
  });

  test('refuses no scopes, a wildcard, a bad env label and a bad --days before opening a store', async () => {
    const { opened, command } = fixture();
    const root = appRoot();
    await expect(command.run(ctxFor(root, ['token', 'create']))).rejects.toBeUltimateError(
      'X_CLI_BAD_FLAG',
    );
    await expect(
      command.run(ctxFor(root, ['token', 'create', '--scopes', 'post:*'])),
    ).rejects.toBeUltimateError('X_CONFIG_INVALID');
    await expect(
      command.run(ctxFor(root, ['token', 'create', '--scopes', 'a:b', '--env', 'live_eu'])),
    ).rejects.toBeUltimateError('X_CONFIG_INVALID');
    await expect(
      command.run(ctxFor(root, ['token', 'create', '--scopes', 'a:b', '--days', '0'])),
    ).rejects.toBeUltimateError('X_CLI_BAD_FLAG');
    expect(opened.count).toBe(0);
  });
});

describe('unit · x token list and revoke', () => {
  test('list answers the summaries of an owner, with no hash and no secret', async () => {
    const { command } = fixture();
    const root = appRoot();
    const created = await command.run(
      ctxFor(root, ['token', 'create', '--scopes', 'a:b', '--user', 'u1']),
    );
    const token = (created.data as { token: string }).token;
    const listed = await command.run(ctxFor(root, ['token', 'list', '--owner', 'u1']));
    const keys = (listed.data as { keys: { scopes: string[] }[] }).keys;
    expect(keys.map((key) => key.scopes)).toEqual([['a:b']]);
    const rendered = `${renderHuman(listed)}\n${renderJson(listed)}`;
    expect(rendered).not.toContain(token.split('_').slice(3).join('_'));
    expect(rendered).not.toContain('keyHash');
  });

  test('a name given at issue is what tells one key of an owner from another', async () => {
    const { command } = fixture();
    const root = appRoot();
    const issue = (...argv: string[]) =>
      command.run(ctxFor(root, ['token', 'create', '--scopes', 'a:b', '--user', 'u1', ...argv]));
    await issue('--name', 'deploy bot');
    await issue();
    const listed = await command.run(ctxFor(root, ['token', 'list', '--owner', 'u1']));
    const names = (listed.data as { keys: { name: string | null }[] }).keys.map((key) => key.name);
    expect(new Set(names)).toEqual(new Set(['deploy bot', null]));
    expect(renderHuman(listed)).toContain('deploy bot');
    expect(renderHuman(listed)).toContain('(no name)');
  });

  test('list without --owner is refused with the flag that answers it', async () => {
    const { command } = fixture();
    await expect(command.run(ctxFor(appRoot(), ['token', 'list']))).rejects.toBeUltimateError(
      'X_CLI_BAD_FLAG',
    );
  });

  test('revoke ends the key, and a second revoke is the same success', async () => {
    const { adapter, command } = fixture();
    const root = appRoot();
    const created = await command.run(ctxFor(root, ['token', 'create', '--scopes', 'a:b']));
    const { token, key } = created.data as { token: string; key: { id: string } };
    const first = await command.run(ctxFor(root, ['token', 'revoke', key.id]));
    expect(first).toMatchObject({ ok: true, data: { revoked: true } });
    await expect(verifyApiKey(adapter, token, clock)).rejects.toBeUltimateError(
      'X_API_KEY_INVALID',
    );
    const again = await command.run(ctxFor(root, ['token', 'revoke', key.id]));
    expect(again).toMatchObject({ ok: true, data: { revoked: false } });
  });
});

describe('unit · x token with a subcommand it does not have', () => {
  // The parser refuses this first; a `ParsedArgs` built by hand reaches the command, and the word
  // is as unknown here as it is there.
  test('a hand-built subcommand is unknown, never "not implemented"', async () => {
    const root = appRoot();
    const ctx = ctxFor(root, ['token', 'list']);
    const args = { ...ctx.args, subcommand: 'grant' };
    const { command } = fixture();
    const refusal: unknown = await command.run({ ...ctx, args }).catch((error: unknown) => error);
    expect(refusal).toBeUltimateError('X_CLI_UNKNOWN_COMMAND');
    expect((refusal as { cause: string }).cause).toContain('x token grant');
    expect((refusal as { fix: string }).fix).toBe('x help token');
  });
});
