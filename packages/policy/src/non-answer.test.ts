// A predicate that answers neither a boolean nor a decision has decided NOTHING, so no combinator
// may read it as "no": `not()` turned the denial of a broken ban rule into an allow for the banned.
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { resetInstrumentation, subscribe } from '@ultimat3/core';
import { definePolicy } from './define';
import { evaluate, evaluateEach, explain, renderTrace } from './evaluate';
import { PREDICATE_NON_ANSWER, resetNonAnswerWarnings } from './non-answer';
import {
  clearPermissions,
  definePermissions,
  knownPermissions,
  permissionDeclarationSites,
  restorePermissions,
} from './permissions';
import type { Policy } from './policy';
import { allow, and, can, canActor, deny, not, or } from './policy';
import { decideBeforeInput, enforceBeforeInput } from './pre-input';
import { scoped } from './scope';
import { enforce } from './surfaces';
import { testActor } from './test-kit';

interface Row {
  readonly banned: boolean;
}

const foundPermissions = knownPermissions();
const foundPermissionSites = permissionDeclarationSites();

beforeEach(() => {
  clearPermissions();
  definePermissions(['post:read', 'post:ban'] as const);
  resetNonAnswerWarnings();
});
afterEach(() => resetInstrumentation());
afterAll(() => restorePermissions(foundPermissions, foundPermissionSites));

const reader = testActor('reader', { permissions: ['post:read'] }).actor;
const args = { input: {}, actor: reader, row: { banned: true } };

/** Every value that is no answer, as the predicate a cast or a JS file hands over. */
const NON_ANSWERS: readonly (readonly [string, () => unknown])[] = [
  ['a Promise of true', () => Promise.resolve(true)],
  ['a Promise of false', () => Promise.resolve(false)],
  ['undefined', () => undefined],
  ['null', () => null],
  ['1', () => 1],
  ['0', () => 0],
  ['a string', () => 'yes'],
  ['{ allowed: "yes" }', () => ({ allowed: 'yes' })],
  ['{ allowed: false } with no reason', () => ({ allowed: false })],
];

type Build = (answer: () => unknown) => Policy<unknown, Row>;
const viaCan: Build = (answer) => can('post:read', answer as () => boolean);
const viaCanActor: Build = (answer) => canActor('post:read', answer as () => boolean);
const viaDefine: Build = (answer) =>
  definePolicy('post:read', { deny: 'errors.banned', check: answer as () => boolean });
const viaScoped: Build = (answer) => scoped(viaCan(answer), () => []);

const BUILDERS: readonly (readonly [string, Build])[] = [
  ['can', viaCan],
  ['canActor', viaCanActor],
  ['definePolicy', viaDefine],
  ['scoped', viaScoped],
];

const no = deny<unknown, Row>('read-only');
const yes = allow<unknown, Row>();

/** Trees whose verdict hangs on the broken clause: each must deny, whatever the nesting. */
const DENYING: readonly (readonly [
  string,
  (rule: Policy<unknown, Row>) => Policy<unknown, Row>,
])[] = [
  ['rule', (rule) => rule],
  ['not(rule)', (rule) => not(rule)],
  ['not(not(rule))', (rule) => not(not(rule))],
  ['not(not(not(rule)))', (rule) => not(not(not(rule)))],
  ['and(allow, not(rule))', (rule) => and(yes, not(rule))],
  ['or(deny, not(rule))', (rule) => or(no, not(rule))],
  ['or(not(rule), deny)', (rule) => or(not(rule), no)],
  ['not(or(rule, deny))', (rule) => not(or(rule, no))],
  ['not(or(deny, rule))', (rule) => not(or(no, rule))],
  ['not(and(rule, allow))', (rule) => not(and(rule, yes))],
  ['not(and(allow, rule))', (rule) => not(and(yes, rule))],
  ['not(or(and(allow, rule), deny))', (rule) => not(or(and(yes, rule), no))],
  ['not(and(or(rule, deny), allow))', (rule) => not(and(or(rule, no), yes))],
  ['not(or(not(rule), deny))', (rule) => not(or(not(rule), no))],
];

describe('a predicate that gave no answer never allows', () => {
  for (const [builder, build] of BUILDERS) {
    test.each(NON_ANSWERS)(`${builder}: %s denies through every nesting`, (_label, answer) => {
      const allowed = DENYING.filter(([, tree]) => evaluate(tree(build(answer)), args).allowed);
      expect(allowed.map(([label]) => label)).toEqual([]);
    });
  }

  test('row narrowing hides every row a broken ban rule could not judge', () => {
    const visible = not(viaCan(() => Promise.resolve(false)));
    const rows = [{ banned: true }, { banned: false }];
    const kept = evaluateEach(visible, { input: {}, actor: reader, rows });
    expect(kept.map((each) => each.allowed)).toEqual([false, false]);
  });

  test('every surface refuses it', () => {
    const rule = not(viaCan(() => undefined));
    for (const surface of ['http', 'live', 'job', 'mcp'] as const) {
      expect(enforce(surface, rule, args)).toBeDefined();
    }
  });

  test('a real answer still inverts, and another clause of an or() still allows', () => {
    const banned = can<unknown, Row>('post:read', ({ row }) => row?.banned === true);
    expect(evaluate(not(banned), args).allowed).toBe(false);
    expect(evaluate(not(banned), { ...args, row: { banned: false } }).allowed).toBe(true);
    expect(
      evaluate(
        or(
          viaCan(() => undefined),
          yes,
        ),
        args,
      ).allowed,
    ).toBe(true);
    // `and` stops at a real "no", so the broken clause never ran and decided nothing.
    expect(
      evaluate(
        not(
          and(
            no,
            viaCan(() => undefined),
          ),
        ),
        args,
      ).allowed,
    ).toBe(true);
  });
});

describe('a hand-built Policy whose run() gives no decision', () => {
  const foreign = (answer: () => unknown): Policy<unknown, Row> => ({
    kind: 'permission',
    label: 'app:rule',
    permissions: [],
    children: [],
    run: answer as Policy<unknown, Row>['run'],
  });

  test.each(NON_ANSWERS)('%s denies alone and through every nesting', (_label, answer) => {
    const allowed = DENYING.filter(([, tree]) => evaluate(tree(foreign(answer)), args).allowed);
    expect(allowed.map(([label]) => label)).toEqual([]);
    expect(evaluate(foreign(answer), args).decision).toEqual({
      allowed: false,
      reason: 'app:rule run() returned no decision',
      code: 'X_FORBIDDEN',
    });
  });
});

describe('before the input parse', () => {
  test.each(NON_ANSWERS)('canActor answering %s is never inverted', (_label, answer) => {
    const rule = viaCanActor(answer);
    for (const [label, tree] of DENYING) {
      const early = decideBeforeInput(tree(rule), { actor: reader });
      expect({ label, allowed: early?.allowed }).toEqual({ label, allowed: false });
    }
    expect(enforceBeforeInput('http', not(rule), { actor: reader })?.surface).toBe('http');
  });

  test('a denial right of an undecided clause waits for the full evaluation', () => {
    // The clause left of it may answer a real "no", and then `not()` allows: the early gate must
    // not refuse a call the full evaluation of the same tree lets through.
    const own = can<unknown, Row>('post:read', ({ row }) => row?.banned === true);
    const tree = not(
      and(
        own,
        viaCanActor(() => undefined),
      ),
    );
    expect(decideBeforeInput(tree, { actor: reader })).toBeUndefined();
    expect(evaluate(tree, { ...args, row: { banned: false } }).allowed).toBe(true);
    expect(evaluate(tree, args).allowed).toBe(false);
  });
});

describe('the author learns of it', () => {
  const warnings = (): Readonly<Record<string, unknown>>[] => {
    const seen: Readonly<Record<string, unknown>>[] = [];
    subscribe('log.record', ({ payload }) => {
      if (payload.message === PREDICATE_NON_ANSWER) seen.push(payload.fields);
    });
    return seen;
  };

  test('explain() and the trace name the clause that gave no answer', () => {
    const evaluation = evaluate(and(yes, not(viaCan(() => Promise.resolve(false)))), args);
    const reason = 'post:read predicate returned neither a boolean nor a decision';
    expect(explain(evaluation)).toBe(
      `and(allow, not(post:read)) -> denied: ${reason} (by post:read)`,
    );
    expect(renderTrace(evaluation)).toContain(`deny  not(post:read) — ${reason}`);
  });

  test('one warning per rule, naming it, what it returned and the edit', () => {
    const seen = warnings();
    const rule = not(viaCan(() => Promise.resolve(true)));
    evaluateEach(rule, { input: {}, actor: reader, rows: [args.row, args.row, args.row] });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      code: 'X_POLICY_PREDICATE_NON_ANSWER',
      rule: 'post:read',
      returned: 'a Promise',
    });
    expect(String(seen[0]?.['fix'])).toStartWith("can('post:read', ");
  });

  test('definePolicy keeps its own deny key and warns too', () => {
    const seen = warnings();
    const decision = evaluate(not(viaDefine(() => undefined)), args).decision;
    expect(decision).toEqual({ allowed: false, reason: 'errors.banned', code: 'X_FORBIDDEN' });
    expect(seen.map((each) => each['returned'])).toEqual(['undefined']);
  });

  test('false is an answer: no warning', () => {
    const seen = warnings();
    evaluate(not(can('post:read', () => false)), args);
    expect(seen).toEqual([]);
  });

  test('a rejecting async predicate denies without an unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const listen = (reason: unknown): void => void unhandled.push(reason);
    process.on('unhandledRejection', listen);
    try {
      const rule = not(viaCan(() => Promise.reject(new TypeError('input to the code under test'))));
      expect(evaluate(rule, args).allowed).toBe(false);
      // A rejection nobody handled is reported at the end of the turn it was made in.
      await new Promise((next) => setTimeout(next, 0));
    } finally {
      process.off('unhandledRejection', listen);
    }
    expect(unhandled).toEqual([]);
  });
});
