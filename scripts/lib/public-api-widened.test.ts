// `WIDENED`: a reviewed row lets one exact new type of one member through, and nothing beside it. The
// live half holds each row to the lock: a member changed again, or gone, leaves a row that says
// nothing any more.

import { describe, expect, test } from 'bun:test';
import { diffApi } from './public-api-breaks';
import type { ApiSymbol } from './public-api-compat-rules';
import { own } from './public-api-compat-rules';
import { LOCK_PATH, parseLock } from './public-api-lock';
import { WIDENED, withWidened } from './public-api-widened';
import { repoRoot } from './run';

const options = (members: Readonly<Record<string, string>>): ApiSymbol => ({
  hash: Object.values(members).join(),
  shape: { kind: 'members', head: 'h', members },
});
const [WAS, NOW, LATER] = ['?11111111', '?22222222', '?33333333'];
const ROWS = { '@ultimat3/x#Options.style': { code: NOW, why: 'why: one more value' } };
const judged = (was: ApiSymbol, now: ApiSymbol, specifier = '@ultimat3/x') =>
  withWidened(specifier, 'Options', was, now, ROWS).shape;

describe('unit · a member reviewed as accepting more', () => {
  test('is judged as it is now, and every other member as it was', () => {
    const was = options({ style: WAS, other: WAS });
    expect(judged(was, options({ style: NOW, other: NOW }))).toEqual({
      kind: 'members',
      head: 'h',
      members: { style: NOW, other: WAS },
    });
  });

  test('changed again, or under the same name elsewhere, is not reviewed', () => {
    const was = options({ style: WAS });
    expect(judged(was, options({ style: LATER }))).toEqual(was.shape);
    expect(judged(was, options({ style: NOW }), '@ultimat3/y')).toEqual(was.shape);
  });

  test('a real row clears its member and leaves a second change a break', () => {
    const { code } = WIDENED['@ultimat3/ui#DateTimeProps.timeStyle'] ?? { code: '' };
    const lock = (members: Readonly<Record<string, string>>) => ({
      '@ultimat3/ui': { DateTimeProps: options(members) },
    });
    const was = lock({ timeStyle: WAS, value: WAS });
    expect(diffApi(was, lock({ timeStyle: code, value: WAS })).breaks).toEqual([]);
    expect(
      diffApi(was, lock({ timeStyle: code, value: NOW })).breaks.map((one) => one.why),
    ).toEqual(['member `value` changed its type']);
  });

  test('an alias reviewed whole is let through at that one hash, and judged again at the next', () => {
    const alias = (hash: string): ApiSymbol => ({
      hash,
      shape: { kind: 'declaration', keyword: 'type', head: hash.slice(0, 8) },
    });
    const rows = { '@ultimat3/x#Fn': { code: 'b'.repeat(16), why: 'why: one more word' } };
    const was = alias('a'.repeat(16));
    const reviewed = alias('b'.repeat(16));
    const later = alias('c'.repeat(16));
    expect(withWidened('@ultimat3/x', 'Fn', was, reviewed, rows)).toEqual(reviewed);
    expect(withWidened('@ultimat3/x', 'Fn', was, later, rows)).toEqual(was);
    expect(withWidened('@ultimat3/y', 'Fn', was, reviewed, rows)).toEqual(was);
  });

  test('every row names a type the lock holds exactly as reviewed', async () => {
    const lock = parseLock(await Bun.file(`${repoRoot()}/${LOCK_PATH}`).json());
    if (typeof lock === 'string') return expect.unreachable(lock);
    const stale = Object.entries(WIDENED).filter(([key, { code, why }]) => {
      const [, specifier = '', symbol = '', member] = /^(.+)#(\w+)(?:\.(\w+))?$/.exec(key) ?? [];
      const entry = own(own(lock.entries, specifier), symbol);
      const shape = entry?.shape;
      const members = shape?.kind === 'members' ? shape.members : undefined;
      const held =
        member === undefined
          ? entry?.hash
          : members === undefined
            ? undefined
            : own(members, member);
      return held !== code || !why.startsWith('why: ');
    });
    expect(stale).toEqual([]);
  });
});
