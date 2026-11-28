/**
 * The generated assertions, driven against actions built to fail each one — because a
 * generated test that cannot fail is worse than none. Assertion 2 accepted ANY UltimateError
 * and sent `{}`, which fails `input:` for every action with a required field: it passed on
 * `X_INPUT_INVALID` for the whole reference app and never once reached a policy.
 */

import { beforeEach, describe, expect, test } from 'bun:test';
import { defineError, isUltimateError, UltimateError } from '@ultimat3/core';
import { allow, can } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import { action } from './action';
import type { ContractTest, ContractTestOptions } from './contract-test';
import { contractTestsFor, documentedDrift, policyTestStubFor } from './contract-test';
import { ContractDriftError } from './errors';
import type { ActionPolicy } from './policy-gate';
import { registerAction, resetActions } from './registry';

const Input = t.object({ postId: t.uuid, notify: t.boolean.default(true) });
const Output = t.object({ id: t.uuid, published: t.boolean });

const publish = (policy: ActionPolicy, options?: ContractTestOptions): readonly ContractTest[] =>
  contractTestsFor(
    action({
      input: Input,
      output: Output,
      policy,
      handle: ({ input }) => ({ id: input.postId, published: input.notify }),
    }).named('publishPost'),
    options,
  );

const denial = (contracts: readonly ContractTest[]): ContractTest => at(contracts, 1);
const garbage = (contracts: readonly ContractTest[]): ContractTest => at(contracts, 0);
const openapi = (contracts: readonly ContractTest[]): ContractTest => at(contracts, 2);

/**
 * The pinned position of each generated assertion. Reaching past the end means the projection
 * emits a different set than the one this file drives — drift in the generator itself, which is
 * a coded failure like any other, not a bare throw with no fix line.
 */
function at(contracts: readonly ContractTest[], index: number): ContractTest {
  const contract = contracts[index];
  if (contract === undefined) {
    throw new ContractDriftError(
      `contractTestsFor emitted ${contracts.length} assertions, so index ${index} is past the end`,
      'bun test packages/action/src/contract-test.contract.test.ts  # then repin the indices',
    );
  }
  return contract;
}

/** The `fix:` is the half an agent runs, so it is asserted as a field, not through `toString`. */
function fixOf(error: unknown): string {
  return isUltimateError(error) ? error.fix : `not an UltimateError: ${String(error)}`;
}

function causeOf(error: unknown): string {
  return isUltimateError(error) ? error.cause : `not an UltimateError: ${String(error)}`;
}

describe('the policy assertion', () => {
  test('holds for can(): a null actor is X_UNAUTHENTICATED, and that IS the policy deciding', async () => {
    // The reason this asserts the denial and not the literal `X_FORBIDDEN`: `can()` is the
    // blessed constructor and it answers a null actor with the authentication code, so a
    // one-code assertion would fail every action authored the way the framework teaches.
    await denial(publish(can('post:publish'))).run();
  });

  test('holds for the tenancy predicate `x g action` scaffolds, which never runs for nobody', async () => {
    // The generated shape, verbatim: `can(perm, ({ actor, input }) => …)`. The grant check
    // short-circuits on a null actor, so the predicate is unreachable here — asserted by
    // making it throw if it is ever reached.
    const guarded = can('post:publish', () => {
      expect.unreachable('the tenancy predicate ran for an actor of null');
    });
    await denial(publish(guarded)).run();
  });

  test('fails when the policy lets an anonymous actor through', async () => {
    // The regression. `allow()` runs the handler for a signed-out caller; with the old `{}`
    // input the schema rejected it first and the assertion reported success.
    const failure = await denial(publish(allow()))
      .run()
      .catch((error: unknown) => error);
    expect(failure).toBeUltimateError('X_CONTRACT_DRIFT');
    expect(causeOf(failure)).toBe('publishPost ran for an actor of null');
  });

  test('a caller refused on the actor alone never reaches the row loader', async () => {
    const seen: unknown[] = [];
    const target = action({
      input: Input,
      output: Output,
      policy: can('post:publish'),
      row: ({ input }) => {
        seen.push(input);
        return null;
      },
      handle: ({ input }) => ({ id: input.postId, published: true }),
    }).named('publishWithRow');

    await denial(contractTestsFor(target)).run();
    expect(seen).toEqual([]);
  });

  test('reaches the policy through the row loader, with the synthesized input', async () => {
    const seen: unknown[] = [];
    // A rule the actor half cannot decide: it reads the row, so the parse and the loader run.
    const rowRule: ActionPolicy = {
      kind: 'permission',
      label: 'own-row',
      permissions: [],
      children: [],
      run: ({ row }) =>
        row === null
          ? { allowed: false, reason: 'no row', code: 'X_FORBIDDEN' }
          : { allowed: true },
    };
    const target = action({
      input: Input,
      output: Output,
      policy: rowRule,
      row: ({ input }) => {
        seen.push(input);
        return null;
      },
      handle: ({ input }) => ({ id: input.postId, published: true }),
    }).named('publishWithRow');

    await denial(contractTestsFor(target)).run();
    expect(seen).toEqual([{ postId: '00000000-0000-4000-8000-000000000000', notify: true }]);
  });

  // `pattern` IS in the IR, so "no value can be synthesized" is knowable BEFORE the invocation.
  // This used to be reported as `X_INPUT_INVALID` surfacing out of the action's own parse, which
  // reads as the action being wrong — the action is fine, `input:` is fine, and the only thing
  // that can supply the value is the author.
  test('reports drift naming the FIELD, before the invocation, when no sample can be built', async () => {
    const target = action({
      input: t.object({ code: t.string.pattern(/^(?=\d)\d+$/) }),
      output: Output,
      policy: can('post:publish'),
      handle: () => ({ id: '00000000-0000-4000-8000-000000000000', published: true }),
    }).named('publishByCode');

    const failure = await denial(contractTestsFor(target))
      .run()
      .catch((error: unknown) => error);
    expect(failure).toBeUltimateError('X_CONTRACT_DRIFT');
    // Not silence, and not a pass: an assertion that could not run says so and says how to fix it.
    expect(causeOf(failure)).toContain('code (must match ^(?=\\d)\\d+$)');
    expect(causeOf(failure)).not.toContain('X_INPUT_INVALID');
    // The exact call to paste — the action's own `input:` is not what answers this.
    expect(fixOf(failure)).toContain('contractTestsFor(publishByCode, { input:');
  });

  test('an explicit `input:` overrides the synthesized one', async () => {
    const target = action({
      input: t.object({ code: t.string.pattern(/^(?=\d)\d+$/) }),
      output: Output,
      policy: can('post:publish'),
      handle: () => ({ id: '00000000-0000-4000-8000-000000000000', published: true }),
    }).named('publishByCode');

    await denial(contractTestsFor(target, { input: { code: '42' } })).run();
  });

  test("a handler's own failure keeps its own stack rather than becoming drift", async () => {
    const target = action({
      input: Input,
      output: Output,
      policy: allow(),
      handle: () => {
        throw new TypeError('undefined is not an object');
      },
    }).named('publishBroken');

    const failure = await denial(contractTestsFor(target))
      .run()
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(TypeError);
  });

  test('a coded failure the policy could not have caused keeps its code, not `input:` drift', async () => {
    // The branch used to read every UltimateError as "before its policy decided". This one is
    // raised after `allow()` let a null actor through, so the old message named a stage it had
    // not checked and offered `input:`, a knob that changes nothing about an output schema.
    const target = action({
      input: Input,
      output: t.object({ id: t.uuid, published: t.boolean }),
      policy: allow(),
      handle: () => ({ id: 'not-a-uuid', published: true }),
    }).named('publishMalformed');

    const failure = await denial(contractTestsFor(target))
      .run()
      .catch((error: unknown) => error);
    expect(failure).toBeUltimateError('X_OUTPUT_INVALID');
    expect(fixOf(failure)).not.toContain('pass `input:`');
  });
});

describe('the garbage assertion', () => {
  test('holds: null is not a valid input for any object schema', async () => {
    await garbage(publish(can('post:publish'))).run();
  });

  test('asks the schema, not the policy — a guarded action is judged on its `input:`', async () => {
    // An anonymous caller is refused before the parse now, so an `invoke` here would report
    // X_UNAUTHENTICATED for every guarded action. The schema accepting a valid value is the drift.
    const contracts = publish(can('post:publish'), {
      garbage: { postId: '00000000-0000-4000-8000-000000000000' },
    });
    const failure = await garbage(contracts)
      .run()
      .catch((error: unknown) => error);
    expect(failure).toBeUltimateError('X_CONTRACT_DRIFT');
    expect(causeOf(failure)).toBe('publishPost accepted the value this assertion sent as garbage');
  });

  /**
   * `garbage` is the caller's, typed `unknown`, and it used to be rendered into the cause with
   * `JSON.stringify` — which THROWS on a circular object and on a bigint. The throw happened on
   * the way INTO the assertion, so the assertion never ran and the test reported the
   * stringifier's `TypeError` in place of the schema's verdict.
   */
  test('a circular garbage value still gets its verdict from the schema', async () => {
    const circular: Record<string, unknown> = { postId: 'not-a-uuid' };
    circular['self'] = circular;

    await garbage(publish(can('post:publish'), { garbage: circular })).run();
  });

  test('a garbage value the schema ACCEPTS is drift, even when it cannot be rendered', async () => {
    // A record of objects accepts anything object-shaped (its keys are the caller's, #1281), so
    // this reaches the branch that REPORTS — the one that used to interpolate the value it cannot
    // render.
    const permissive = action({
      input: t.record(t.object({})),
      output: t.object({}),
      policy: allow(),
      handle: () => ({}),
    }).named('acceptAnything');

    const circular: Record<string, unknown> = {};
    circular['self'] = circular;

    const failure = await garbage(contractTestsFor(permissive, { garbage: circular }))
      .run()
      .catch((error: unknown) => error);

    expect(failure).toBeUltimateError('X_CONTRACT_DRIFT');
    // The value is a logger FIELD, never a rendered one: the cause names the action and the fix
    // names the edit, and neither reaches for a value that refuses to be a string.
    expect(fixOf(failure)).toStartWith(
      'input: t.object({ ... })   // tighten it in the acceptAnything definition',
    );
  });
});

describe('the OpenAPI assertion', () => {
  beforeEach(() => {
    resetActions();
  });

  const order = () =>
    action({
      input: Input,
      output: Output,
      policy: can('order:archive'),
      handle: ({ input }) => ({ id: input.postId, published: input.notify }),
    });

  test('holds for a named action nothing else in the registry shadows', async () => {
    registerAction('archivePost', order());
    await openapi(publish(can('post:publish'))).run();
  });

  test('holds for the seated action itself', async () => {
    const seated = registerAction('publishPost', order());
    await openapi(contractTestsFor(seated)).run();
  });

  test('fails: another registered action owns the path in the document the app publishes', async () => {
    // `pluralize` leaves a trailing `s` alone, so these two names are one route. A document built
    // from this action ALONE always held its own path — which is the assertion that could not fail.
    registerAction('archiveOrders', order());
    const failure = await openapi(contractTestsFor(order().named('archiveOrder')))
      .run()
      .catch((error: unknown) => error);

    expect(failure).toBeUltimateError('X_CONTRACT_DRIFT');
    expect(causeOf(failure)).toContain('archiveOrders');
    expect(fixOf(failure)).toContain('archiveOrder');
  });

  test('is generated third, named for the action', () => {
    const contract = openapi(publish(can('post:publish')));

    expect(contract.name).toBe('publishPost: OpenAPI document contains its operation');
  });
});

describe('policyTestStubFor', () => {
  test('emits source text — never executed — that imports and drives the named action', () => {
    const target = action({
      input: Input,
      output: Output,
      policy: can('post:publish'),
      handle: ({ input }) => ({ id: input.postId, published: input.notify }),
    }).named('publishPost');

    const stub = policyTestStubFor(target);

    expect(typeof stub).toBe('string');
    expect(stub).toContain("import { publishPost } from './actions'");
    expect(stub).toContain('for (const contract of contractTestsFor(publishPost))');
    // The generated file assumes `test()` is ambient — a bun:test / vitest global — and never
    // imports it itself, because the app owns that import in whichever file it pastes this into.
    expect(stub).toContain('test(contract.name, async () => {');
    expect(stub).toContain('await contract.run();');
  });

  test('an audited action with no sink keeps X_AUDIT_SINK_MISSING, not a drift about `input:`', async () => {
    const audited = contractTestsFor(
      action({
        input: Input,
        output: Output,
        policy: can('post:publish'),
        audit: true,
        handle: ({ input }) => ({ id: input.postId, published: input.notify }),
      }).named('publishPost'),
    );

    // The garbage assertion asks the schema alone, so it holds; the denial assertion invokes, and
    // the refusal `invoke` raises before anything else keeps its own code and fix.
    await garbage(audited).run();
    const failure = await denial(audited)
      .run()
      .catch((error: unknown) => error);

    expect((failure as { code?: string }).code).toBe('X_AUDIT_SINK_MISSING');
    expect((failure as { fix?: string }).fix).toContain('auditSink: postgresAuditSink(');
  });

  test('names whichever action is passed, not a fixed literal', () => {
    const other = action({
      input: Input,
      output: Output,
      policy: can('post:publish'),
      handle: ({ input }) => ({ id: input.postId, published: input.notify }),
    }).named('archivePost');

    const stub = policyTestStubFor(other);

    expect(stub).toContain("import { archivePost } from './actions'");
    expect(stub).toContain('contractTestsFor(archivePost)');
    expect(stub).not.toContain('publishPost');
  });
});

// Security audit of plan 101 sweep 1c: an action NAME is whatever `.named()` was handed — nothing
// validates its alphabet — and it rides into `x actions show <name>`.
describe('the OpenAPI drift refusal', () => {
  test('an action name carrying shell syntax never reaches the describe command', () => {
    const fix = documentedDrift('/api/x', 'owner', 'x$(touch pwned)').fix;
    expect(fix.startsWith('x actions show <action> --json')).toBe(true);
    expect(documentedDrift('/api/x', 'owner', 'publishPost').fix).toStartWith(
      'x actions show publishPost --json',
    );
    expect(documentedDrift('/api/x', undefined, 'x$(id)').fix).toStartWith('x verify --json');
  });
});

// 39-action-declared-errors: the static half. Only an action declaring `errors:` gets the
// assertion, and it reads the handler's own source — a literal, or a `defineError` class.
describe('the declared-errors assertion', () => {
  const Stray = defineError({
    code: 'X_CONTRACT_FIXTURE_STRAY',
    title: 'contract fixture: a refusal nobody declared',
    status: 409,
    cause: 'a fixture',
    fix: 'nothing: a fixture',
  });
  const Listed = defineError({
    code: 'X_CONTRACT_FIXTURE_LISTED',
    title: 'contract fixture: a declared refusal',
    status: 404,
    cause: 'a fixture',
    fix: 'nothing: a fixture',
  });
  const scanOf = (contracts: readonly ContractTest[]): ContractTest | undefined =>
    contracts.find((contract) => contract.name.endsWith('names only the errors it declares'));
  const declaring = (errors: readonly string[] | undefined, handle: () => never) =>
    contractTestsFor(
      action({
        input: Input,
        output: Output,
        policy: can('post:publish'),
        ...(errors === undefined ? {} : { errors }),
        handle,
      }).named('publishPost'),
    );

  test('an action declaring nothing gets no extra assertion', () => {
    expect(scanOf(publish(can('post:publish')))).toBeUndefined();
  });

  test('a stray X_ literal in the handler fails it, naming the code', async () => {
    const contract = scanOf(
      declaring(['X_CONTRACT_FIXTURE_LISTED'], () => {
        throw new UltimateError({
          code: 'X_CONTRACT_FIXTURE_STRAY',
          cause: 'a fixture',
          fix: 'nothing: a fixture',
        });
      }),
    );
    const error = await contract?.run().then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(isUltimateError(error) && error.code).toBe('X_ERROR_UNDECLARED');
    expect(fixOf(error)).toContain(
      "'X_CONTRACT_FIXTURE_STRAY' ]   # add it in the publishPost definition",
    );
  });

  test('a defineError class outside the list fails it; the declared one passes', async () => {
    const stray = scanOf(
      declaring(['X_CONTRACT_FIXTURE_LISTED'], () => {
        throw new Stray();
      }),
    );
    await expect(stray?.run()).rejects.toMatchObject({ code: 'X_ERROR_UNDECLARED' });
    const listed = scanOf(
      declaring(['X_CONTRACT_FIXTURE_LISTED'], () => {
        throw new Listed();
      }),
    );
    expect(listed).toBeDefined();
    await listed?.run();
  });
});
