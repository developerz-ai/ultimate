// The third edit `new-error-code` makes: the code's HTTP status, decided in the same run as its
// registration and its wiki row. Split from `new-error-code.test.ts` at the 500-line ceiling.

import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
// why: Bun has no mkdir of its own.
import { mkdir } from 'node:fs/promises';
import { HTTP_STATUS_MAX_TIER } from './error-map';
import { ownerPage } from './lib/error-code-pages';
import { backlogPinIn, statusRowIn } from './lib/error-code-plan';
import { REPO_SCAN_TIMEOUT_MS } from './lib/run';
import { ScriptError } from './lib/script-error';
import {
  newErrorCode,
  offSocketPinIn,
  STATUS_BACKLOG,
  STATUS_TABLE,
  STATUS_TABLE_MAX_TIER,
  STATUS_TABLE_SLICES,
  statusDecision,
  statusTableFor,
  WIKI_PAGE,
} from './new-error-code';
import {
  fixtureRoot,
  ROOT,
  read,
  refusal,
  removeFixtureRoots,
  transpiles,
} from './new-error-code.fixtures';

setDefaultTimeout(REPO_SCAN_TIMEOUT_MS);
afterAll(removeFixtureRoots);

describe('the HTTP status is decided in the same edit', () => {
  // Three workers registered a code, got a green script, and met `X_ERROR_STATUS_MISSING` on the
  // gate's `errors` step: nothing had decided whether the code answers a request (plan 101).
  const money = (code: string, ...rest: string[]) => [
    code,
    '--package',
    'money',
    '--title',
    'a title',
    '--cause',
    'what usually makes it happen',
    '--fix',
    'x doctor --json',
    ...rest,
  ];

  test('--status writes the row in the status table, inside the literal', async () => {
    const dir = await fixtureRoot();
    const result = await newErrorCode(dir, money('X_MONEY_PROBE_ONLY', '--status', '422'));
    expect(result.written).toEqual([
      'packages/money/src/errors.ts',
      ownerPage('money'),
      WIKI_PAGE,
      statusTableFor('money'),
    ]);
    const table = await read(dir, statusTableFor('money'));
    expect(table).toContain('  // @ultimat3/money — a title\n  X_MONEY_PROBE_ONLY: 422,\n');
    // Inside the literal: nothing after its close names the code.
    expect(table.slice(table.lastIndexOf('} satisfies'))).not.toContain('X_MONEY_PROBE_ONLY');
    expect(transpiles(table)).toBe(true);
    expect(await read(dir, STATUS_BACKLOG)).not.toContain('X_MONEY_PROBE_ONLY');
  });

  test('--off-socket pins it in the backlog, in its package`s group', async () => {
    const dir = await fixtureRoot();
    const result = await newErrorCode(dir, money('X_MONEY_PROBE_ONLY', '--off-socket'));
    expect(result.written).toEqual([
      'packages/money/src/errors.ts',
      ownerPage('money'),
      WIKI_PAGE,
      STATUS_BACKLOG,
    ]);
    const backlog = await read(dir, STATUS_BACKLOG);
    // In money's own group: between its opening line and the first `],` after it.
    const [, after = ''] = backlog.split('\n  money: [');
    const [group = ''] = after.split('\n  ],');
    expect(group).toContain("'X_MONEY_PROBE_ONLY'");
    expect(transpiles(backlog)).toBe(true);
    expect(await read(dir, statusTableFor('money'))).not.toContain('X_MONEY_PROBE_ONLY');
  });

  test('--off-socket is a DECISION: it lands in OFF_SOCKET, never in the shrink-only UNDECIDED', async () => {
    const dir = await fixtureRoot();
    // money has a group in BOTH lists; `time` has one only in UNDECIDED, so OFF_SOCKET opens one.
    await mkdir(`${dir}/packages/time/src`, { recursive: true });
    await Bun.write(
      `${dir}/packages/time/src/errors.ts`,
      "export const TIME_TITLES = {\n  X_A: 'a',\n};\n",
    );
    await newErrorCode(dir, money('X_MONEY_PROBE_ONLY', '--off-socket'));
    const time = money('X_TIME_PROBE_ONLY', '--off-socket').with(2, 'time');
    await newErrorCode(dir, time);
    const written = await import(`${dir}/${STATUS_BACKLOG}`);
    expect(written.OFF_SOCKET.money).toContain('X_MONEY_PROBE_ONLY');
    expect(written.OFF_SOCKET.time).toEqual(['X_TIME_PROBE_ONLY']);
    expect(written.UNDECIDED.money).not.toContain('X_MONEY_PROBE_ONLY');
    expect(written.UNDECIDED.time).not.toContain('X_TIME_PROBE_ONLY');
  });

  test('a code UNDECIDED already pins is refused, not decided twice', async () => {
    const dir = await fixtureRoot();
    const pinned = 'X_ALLOCATION_INVALID';
    expect(await refusal(newErrorCode(dir, money(pinned, '--off-socket')))).toBe(
      'X_NEW_ERROR_CODE_EXISTS',
    );
  });

  test('a one-line group and a package with no group yet both take the pin', async () => {
    const dir = await fixtureRoot();
    await mkdir(`${dir}/packages/policy/src`, { recursive: true });
    await Bun.write(
      `${dir}/packages/policy/src/errors.ts`,
      "export const POLICY_TITLES = {\n  X_A: 'a',\n};\n",
    );
    await newErrorCode(dir, [
      'X_POLICY_PROBE_ONLY',
      '--package',
      'policy',
      '--title',
      't',
      '--cause',
      'what usually makes it happen',
      '--fix',
      'f',
      '--off-socket',
    ]);
    const backlog = await read(dir, STATUS_BACKLOG);
    // Whatever the real group holds today, the pin joins it at the end of the same line.
    expect(backlog).toMatch(/^ {2}policy: \['X_ROLE_REDEFINED'.*, 'X_POLICY_PROBE_ONLY'\],$/m);
    // `time` pins nothing yet: a group is created for it, before the close.
    await mkdir(`${dir}/packages/time/src`, { recursive: true });
    await Bun.write(
      `${dir}/packages/time/src/errors.ts`,
      "export const TIME_TITLES = {\n  X_A: 'a',\n};\n",
    );
    await newErrorCode(dir, [
      'X_TIME_PROBE_ONLY',
      '--package',
      'time',
      '--title',
      't',
      '--cause',
      'what usually makes it happen',
      '--fix',
      'f',
      '--off-socket',
    ]);
    const after = await read(dir, STATUS_BACKLOG);
    expect(after).toContain("  time: ['X_TIME_PROBE_ONLY'],\n};");
    expect(transpiles(after)).toBe(true);
  });

  test('neither flag, or both, is refused naming both — and nothing is written', async () => {
    const dir = await fixtureRoot();
    const before = [
      await read(dir, 'packages/money/src/errors.ts'),
      await read(dir, ownerPage('money')),
      await read(dir, WIKI_PAGE),
      await read(dir, statusTableFor('money')),
      await read(dir, STATUS_BACKLOG),
    ];
    for (const rest of [[], ['--status', '422', '--off-socket']]) {
      const error = await newErrorCode(dir, money('X_MONEY_PROBE_ONLY', ...rest)).then(
        () => expect.unreachable('the generator wrote with no status decided'),
        (thrown: unknown) => thrown,
      );
      if (!(error instanceof ScriptError)) return expect.unreachable('not a ScriptError');
      expect(error.code).toBe('X_NEW_ERROR_CODE_INVALID');
      expect(error.fix).toContain('--status <n>');
      expect(error.fix).toContain('--off-socket');
    }
    expect(
      await refusal(newErrorCode(dir, money('X_MONEY_PROBE_ONLY', '--status', 'teapot'))),
    ).toBe('X_NEW_ERROR_CODE_INVALID');
    expect(await refusal(newErrorCode(dir, money('X_MONEY_PROBE_ONLY', '--status', '99')))).toBe(
      'X_NEW_ERROR_CODE_INVALID',
    );
    expect([
      await read(dir, 'packages/money/src/errors.ts'),
      await read(dir, ownerPage('money')),
      await read(dir, WIKI_PAGE),
      await read(dir, statusTableFor('money')),
      await read(dir, STATUS_BACKLOG),
    ]).toEqual(before);
  });

  test('http takes no --off-socket: its own test holds every code it owns to a row', () => {
    expect(() => statusDecision('http', ['--off-socket'])).toThrow(/status row/);
    expect(statusDecision('http', ['--status', '500'])).toEqual({ kind: 'row', status: 500 });
    expect(statusDecision('db', ['--off-socket'])).toEqual({ kind: 'pin' });
  });

  test('a tier-5 package is outside the table: no flag is asked for, and one is refused', async () => {
    const dir = await fixtureRoot();
    await mkdir(`${dir}/packages/cli/src`, { recursive: true });
    await Bun.write(
      `${dir}/packages/cli/src/error-codes.ts`,
      "export const CLI_TITLES = {\n  X_A: 'a',\n};\n",
    );
    const argv = [
      'X_CLI_PROBE_ONLY',
      '--package',
      'cli',
      '--title',
      't',
      '--cause',
      'what makes it happen',
      '--fix',
      'f',
    ];
    // The CLI types one fix per code, so its fix table is part of the edit and has to be there.
    expect(await refusal(newErrorCode(dir, argv))).toBe('X_NEW_ERROR_CODE_INVALID');
    const fixes = 'packages/cli/src/mcp-errors.ts';
    await Bun.write(`${dir}/${fixes}`, "const CLI_FIXES = {\n  X_A: 'x help --json',\n};\n");
    expect(await refusal(newErrorCode(dir, [...argv, '--status', '500']))).toBe(
      'X_NEW_ERROR_CODE_INVALID',
    );
    const result = await newErrorCode(dir, argv);
    expect(result.written).toEqual([
      'packages/cli/src/error-codes.ts',
      ownerPage('cli'),
      WIKI_PAGE,
      fixes,
    ]);
  });

  test('a code the table or the backlog already names, and a file with no literal, are refused', () => {
    const input = { code: 'X_A_B', pkg: 'money', title: 't', cause: 'c', fix: 'f' };
    const codeOf = (run: () => unknown): string => {
      try {
        run();
      } catch (error) {
        return error instanceof ScriptError ? error.code : 'not a ScriptError';
      }
      return 'planned';
    };
    const table =
      'export const ERROR_STATUS = {\n  X_A_B: 400,\n} satisfies Readonly<Record<string, number>>;\n';
    expect(codeOf(() => statusRowIn(table, 'error-map.ts', input, 400))).toBe(
      'X_NEW_ERROR_CODE_EXISTS',
    );
    expect(codeOf(() => statusRowIn('export const x = 1;\n', 'error-map.ts', input, 400))).toBe(
      'X_NEW_ERROR_CODE_INVALID',
    );
    // With no trailing note, the row lands directly before the close.
    expect(statusRowIn(table, 'error-map.ts', { ...input, code: 'X_C_D' }, 409)).toContain(
      '  X_A_B: 400,\n  // @ultimat3/money — t\n  X_C_D: 409,\n} satisfies',
    );
    expect(
      codeOf(() => backlogPinIn("export const B = {\n  money: ['X_A_B'],\n};\n", 'b.ts', input)),
    ).toBe('X_NEW_ERROR_CODE_EXISTS');
    expect(codeOf(() => backlogPinIn('export const B = 1;\n', 'b.ts', input))).toBe(
      'X_NEW_ERROR_CODE_INVALID',
    );
    // A backlog with no OFF_SOCKET literal is not the two-list file: refused, never guessed at.
    expect(
      codeOf(() => offSocketPinIn('export const B = {\n  money: [],\n};\n', 'b.ts', input)),
    ).toBe('X_NEW_ERROR_CODE_INVALID');
  });

  test('every package at or under the bound has a slice, and the composed table imports each one', async () => {
    const composed = await Bun.file(`${ROOT}/${STATUS_TABLE}`).text();
    for (const slice of STATUS_TABLE_SLICES) {
      expect(await Bun.file(`${ROOT}/${slice}`).exists()).toBe(true);
      const module = slice.slice(slice.lastIndexOf('/') + 1, -'.ts'.length);
      expect(composed).toContain(`from './${module}'`);
    }
    for (const pkg of ['core', 'money', 'db', 'entity', 'auth', 'http', 'action', 'jobs', 'ui']) {
      expect(STATUS_TABLE_SLICES).toContain(statusTableFor(pkg));
    }
    expect(statusTableFor('http')).not.toBe(statusTableFor('entity'));
  });

  test('a code ANOTHER slice already names is refused — a spread would take the last one silently', async () => {
    const dir = await fixtureRoot();
    const other = statusTableFor('action');
    const held = await read(dir, other);
    await Bun.write(
      `${dir}/${other}`,
      held.replace('\n} satisfies', '\n  X_MONEY_PROBE_ONLY: 409,\n} satisfies'),
    );
    const before = await read(dir, statusTableFor('money'));
    expect(await refusal(newErrorCode(dir, money('X_MONEY_PROBE_ONLY', '--status', '422')))).toBe(
      'X_NEW_ERROR_CODE_EXISTS',
    );
    expect(await read(dir, statusTableFor('money'))).toBe(before);
    expect(await read(dir, 'packages/money/src/errors.ts')).not.toContain('X_MONEY_PROBE_ONLY');
  });

  test('the slice a row lands in is still a module: the literal closes after it', async () => {
    const dir = await fixtureRoot();
    await newErrorCode(dir, money('X_MONEY_PROBE_ONLY', '--status', '422'));
    const slice = await read(dir, statusTableFor('money'));
    expect(transpiles(slice)).toBe(true);
    expect(slice.trimEnd().endsWith('} satisfies Readonly<Record<string, number>>;')).toBe(true);
  });

  test('the tier bound is the status guard`s own, restated only so the generator loads mid-edit', () => {
    expect(STATUS_TABLE_MAX_TIER).toBe(HTTP_STATUS_MAX_TIER);
  });
});
