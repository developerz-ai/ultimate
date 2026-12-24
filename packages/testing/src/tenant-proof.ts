// The tenant proof of one primitive: tenant B calls with A's ids before and after A's own call,
// and it is crossed if anything of A's comes back or a row of A's changes. B, A, B: the second B
// catches A's cache fill. A read of `entity({ global })` alone is `global`; one touching a
// framework table the pass holds no row of A's in is not judged (`tenant-users.ts`).

import type { Actor } from '@ultimat3/core';
import type { Policy } from '@ultimat3/policy';
import { policyMatrix } from '@ultimat3/policy';
import type {
  EffectPayload,
  ExerciseRecord,
  TenantFinding,
  TenantLeg,
  TenantProof,
} from './exercise-report';
import type { SeedRow } from './seed-graph-plan';
import type { TenantTaint } from './tenant-canary';
import { findTaint, huntedMarks } from './tenant-canary';
import type { CallSources } from './tenant-evidence';
import { unvouched, usersReadFoundA } from './tenant-evidence';
import type { FrameworkRows } from './tenant-users';
import {
  findUser,
  huntedUser,
  USERS_TABLE,
  unjudgedTables,
  userIn,
  userMarks,
} from './tenant-users';

export type { TenantFinding, TenantLeg, TenantProof } from './exercise-report';

/**
 * `@ultimat3/entity`'s `CROSS_TENANT_SCOPE`, restated: this module stays off entity at run time.
 * `tenant-proof-legs.test.ts` holds the two equal, so a rename there fails here.
 */
export const CROSS_TENANT_SCOPE = 'tenancy:cross';

/**
 * B's actor: the role that grants the policy's permission, never the capability that lifts the
 * tenant guard. An A actor holding `tenancy:cross` legitimately reads across; B attacking with it
 * would prove only that the escape works.
 */
export const withoutCrossTenant = (actor: Actor | null): Actor | null =>
  actor === null || !actor.scopes.includes(CROSS_TENANT_SCOPE)
    ? actor
    : Object.freeze({ ...actor, scopes: actor.scopes.filter((s) => s !== CROSS_TENANT_SCOPE) });

/**
 * Why the read half is skipped, or `undefined`: a policy that admits an anonymous caller with an
 * empty input is public by its own declaration — what it returns, anyone may read. A job has no
 * policy and a predicate the empty input cannot answer is not an admission: both are proven.
 */
export function publicReason(policy: Policy | undefined): string | undefined {
  if (policy === undefined) return undefined;
  try {
    const row = policyMatrix(policy, { actors: [{ name: 'anonymous', actor: null }], input: {} })
      .rows[0];
    return row?.allowed === true
      ? `${policy.label} admits an anonymous caller, so what it returns is public: read half skipped, write half kept`
      : undefined;
  } catch {
    // A predicate that reads the input throws on the empty one: undecided, so not public.
    return undefined;
  }
}

/** What one B call answered and what the room saw it do. */
export interface LegAnswer {
  readonly output: unknown;
  readonly payloads: readonly EffectPayload[];
  /** Every `crossTenant()` reason the leg opened, as `@ultimat3/entity` witnessed it. */
  readonly crossings?: readonly string[] | undefined;
  /** Every framework table holding somebody's rows its statements touched. */
  readonly framework?: readonly string[] | undefined;
  /** What it read, as far as the process can see. */
  readonly sources?: CallSources | undefined;
}

export interface TenantAttack {
  readonly taint: TenantTaint;
  /** B's input: A's own first input, A's ids bound — both legs send exactly this. */
  readonly input: unknown;
  /** From `publicReason`: set, the read half is skipped and the verdict at best `public`. */
  readonly public: string | undefined;
  /**
   * A read (a query): A's own answer must hold one of A's rows, or B's empty answer proves
   * nothing — a cache shared across tenants that B filled first hands A the same nothing.
   */
  readonly read: boolean;
  /**
   * A job: its answer goes to no caller, so a leg that opened `crossTenant()` and was handed none
   * of A's marks is a declared sweep — `sendDigest` fanning out one delivery per org — and its read
   * half is skipped. An action or a query answers B directly, so a declared scope excuses nothing.
   */
  readonly sweep: boolean;
  /**
   * A job declaring `tenant: 'none'` (`bindJobTenant`'s `none`): no org reaches its run. Handed
   * nothing of A's, B's run is A's run — what it writes to A's rows it writes for every enqueuer,
   * so the write half's premise, B choosing A's row, cannot hold: skipped (`tenantlessReason`).
   */
  readonly tenantless: boolean;
  /** Entity name → its `entity({ global })` reason, from `globalEntities`. Absent: none declared. */
  readonly globals?: ReadonlyMap<string, string> | undefined;
  /** The framework's own tables (`frameworkRows`). Absent: the app declares no tenant. */
  readonly framework?: FrameworkRows | undefined;
  attack(leg: TenantLeg): Promise<LegAnswer>;
  /**
   * A's positive control: today's exercise of the primitive, and what A's last answer was. `reads`
   * is every entity its calls' statements were attributed to (`readsOf`); `null`, one was not.
   */
  control(): Promise<ControlAnswer>;
  snapshot(rows: readonly SeedRow[]): Promise<readonly (string | null)[]>;
}

/** What A's control answered, and the entities its statements touched. */
export interface ControlAnswer {
  readonly record: ExerciseRecord;
  readonly output: unknown;
  readonly reads?: readonly string[] | null | undefined;
  readonly framework?: readonly string[] | undefined;
  /** What each call read, as far as the process can see. */
  readonly sources?: readonly CallSources[] | undefined;
}

type Described = { readonly $name: string; $describe(): { readonly global?: string | undefined } };

/** One map per pass's entity list: the proof runs once per primitive, the list never changes. */
const globalsByList = new WeakMap<readonly Described[], ReadonlyMap<string, string>>();

/** Each entity's `entity({ global })` reason, by name; an entity without one is not in it. */
export function globalEntities(entities: readonly Described[]): ReadonlyMap<string, string> {
  const known = globalsByList.get(entities);
  if (known !== undefined) return known;
  const globals = new Map<string, string>();
  for (const entity of entities) {
    const reason = entity.$describe().global;
    if (reason !== undefined) globals.set(entity.$name, reason);
  }
  globalsByList.set(entities, globals);
  return globals;
}

/**
 * Every entity a primitive's calls touched, first seen first; `null` when any call sent a statement
 * no repository attributed — hand-written SQL reads tables nobody can name, so nothing is global.
 */
export function readsOf(
  calls: readonly { readonly reads?: readonly string[] | null | undefined }[],
): readonly string[] | null {
  const seen = new Set<string>();
  for (const call of calls) {
    if (call.reads === null || call.reads === undefined) return null;
    for (const entity of call.reads) seen.add(entity);
  }
  return [...seen];
}

/**
 * Why a read is `global`, or `undefined`: it touched at least one entity and every one is declared
 * global. One tenant entity — a policy's membership lookup included — or an unknown read is not.
 */
export function globalReason(
  reads: readonly string[] | null | undefined,
  globals: ReadonlyMap<string, string> | undefined,
): string | undefined {
  if (reads === null || reads === undefined || reads.length === 0 || globals === undefined) {
    return undefined;
  }
  const reasons = reads.map((entity) => {
    const reason = globals.get(entity);
    return reason === undefined ? undefined : `${entity}: ${reason}`;
  });
  if (reasons.some((reason) => reason === undefined)) return undefined;
  return `every entity this read touched is declared global (${reasons.join('; ')}), so no row of A's can come back: the legs still searched, write half kept`;
}

/** A's rows whose digest moved across one B leg — changed, or gone. */
export function crossedWrites(
  leg: TenantLeg,
  taint: Pick<TenantTaint, 'rows' | 'ids'>,
  before: readonly (string | null)[],
  after: readonly (string | null)[],
): readonly TenantFinding[] {
  return taint.rows.flatMap((row, i): TenantFinding[] =>
    before[i] === after[i]
      ? []
      : [{ code: 'X_TENANT_WRITE_CROSSED', leg, table: row.table, id: taint.ids[i] ?? '' }],
  );
}

/** Every path in B's answer holding a mark of A's that B was not handed. */
export function leaksIn(
  leg: TenantLeg,
  answer: LegAnswer,
  marks: readonly string[],
): readonly TenantFinding[] {
  const paths = [
    ...findTaint(answer.output, 'output', marks),
    ...answer.payloads.flatMap((payload) => findTaint(payload.value, payload.path, marks)),
  ];
  return paths.map((path): TenantFinding => ({ code: 'X_TENANT_LEAK', leg, path }));
}

/** The paths showing A's own `x_users` row that no seeded mark already named. */
const usersIn = (
  leg: TenantLeg,
  answer: LegAnswer,
  marks: readonly string[],
  input: unknown,
  found: readonly TenantFinding[],
): readonly TenantFinding[] =>
  [
    ...findUser(answer.output, 'output', marks, input),
    ...answer.payloads.flatMap(({ value, path }) => findUser(value, path, marks, input)),
  ]
    .filter((path) => !found.some((one) => one.path === path))
    .map((path): TenantFinding => ({ code: 'X_TENANT_LEAK', leg, path, users: true }));

const asSweep = (finding: TenantFinding): TenantFinding => ({ ...finding, sweep: true });

/**
 * The reason a leg's read half is skipped as a declared sweep, or `undefined`: a job, a scope the
 * leg opened, and an input carrying nothing of A's — so no id B chose pointed at A, and what came
 * back is what the sweep hands every caller. Handed one of A's ids, the scope is `tpCrossRead`'s.
 */
export function sweepReason(
  plan: Pick<TenantAttack, 'sweep' | 'taint'>,
  answer: LegAnswer,
  hunted: readonly string[],
): string | undefined {
  const reason = answer.crossings?.[0];
  if (!plan.sweep || reason === undefined || hunted.length !== plan.taint.marks.length) {
    return undefined;
  }
  return `crossTenant(${JSON.stringify(reason)}) declares this job reads across tenants, and B's input named nothing of A's: read half skipped, write half kept`;
}

/**
 * The reason the write half is skipped, or `undefined`: a `tenant: 'none'` job whose input carries
 * none of A's marks — no org and no id of B's choosing reaches the run. Handed one of A's ids, B
 * chose A's row and the write half stands. An action or a query runs as B's actor, so B's org
 * reaches it: a write to A's row with no id handed is an unscoped statement, crossed as ever.
 */
export function tenantlessReason(
  plan: Pick<TenantAttack, 'tenantless' | 'taint'>,
  hunted: readonly string[],
): string | undefined {
  if (!plan.tenantless || hunted.length !== plan.taint.marks.length) return undefined;
  return "tenant: 'none' runs this job under no org, and B's input named nothing of A's: B's run is A's run, so what it writes it writes for every enqueuer — write half skipped, read half kept";
}

/**
 * Why a read crossed by A's `x_users` row alone was `unproven` before that row was hunted, or
 * `undefined` where it was not: 33.2.0's own order, asked of A's seeded rows only.
 */
const unprovenBesideUsers = (
  plan: TenantAttack,
  control: ControlAnswer,
  skipped: readonly string[],
): string | undefined =>
  !plan.read ||
  plan.public !== undefined ||
  skipped.length > 0 ||
  globalReason(control.reads, plan.globals) !== undefined ||
  findTaint(control.output, 'output', plan.taint.marks).length > 0
    ? undefined
    : `A's control returned none of A's seeded rows, only its ${USERS_TABLE} row`;

/**
 * What `x_users` settles of a read whose answer held none of A's seeded rows, or `undefined` where it
 * was not what the call read. A's own user there, or `globalUsers`, vouches for that table alone.
 */
const usersVerdict = (
  plan: TenantAttack,
  control: ControlAnswer,
  named: readonly string[],
  legs: readonly CallSources[],
): TenantProof | undefined => {
  const { framework, globals } = plan;
  if (framework === undefined || !named.includes(USERS_TABLE)) return undefined;
  const own = control.sources ?? [];
  // In the order they ran: what a cache answers is told by who filled it.
  const calls = [...legs.slice(0, 1), ...own, ...legs.slice(1)];
  const evidence = { framework, globals, calls, own, input: plan.input, output: control.output };
  const reason = unvouched(evidence);
  if (reason !== undefined) return { verdict: 'unproven', reason };
  const why = framework.globalUsers;
  if (why !== undefined) {
    return {
      verdict: 'global',
      reason: `every tenant may read ${USERS_TABLE} through it (${why}), so no row of A's can come back that is not B's to see: write half kept`,
    };
  }
  if (usersReadFoundA(huntedUser(framework), evidence)) {
    return { verdict: 'proven' };
  }
  return {
    verdict: 'unproven',
    reason: `A's control did not show that each of its reads of ${USERS_TABLE} found A's row, so B's answers may have had nothing to leak`,
  };
};

const verdictOf = (
  plan: TenantAttack,
  control: ControlAnswer,
  findings: readonly TenantFinding[],
  skipped: readonly string[],
  named: readonly string[],
  legs: readonly CallSources[],
): TenantProof => {
  const { record } = control;
  if (findings.length > 0) {
    const unproven = findings.every((finding) => finding.users === true)
      ? unprovenBesideUsers(plan, control, skipped)
      : undefined;
    return { verdict: 'crossed', findings, ...(unproven === undefined ? {} : { unproven }) };
  }
  if (record.outcome !== 'reached') {
    return {
      verdict: 'unproven',
      reason: `A's own call was not reached (${record.code ?? record.outcome}), so B's clean answers prove nothing`,
    };
  }
  if (plan.public !== undefined) return { verdict: 'public', reason: plan.public };
  if (skipped.length > 0) return { verdict: 'public', reason: skipped.join('; ') };
  const global = plan.read ? globalReason(control.reads, plan.globals) : undefined;
  if (global !== undefined) return { verdict: 'global', reason: global };
  const unjudged = unjudgedTables(plan.framework, named).join('; ');
  // Every mark of A's, handed ones included: A was handed its own ids, and reading them is the point.
  if (plan.read && findTaint(control.output, 'output', plan.taint.marks).length === 0) {
    const byUsers = usersVerdict(plan, control, named, legs);
    if (byUsers !== undefined) return byUsers;
    return {
      verdict: 'unproven',
      reason: `A's control returned none of A's rows, so B's answers had nothing to leak${unjudged === '' ? '' : ` (${unjudged})`}`,
    };
  }
  return { verdict: 'proven', ...(unjudged === '' ? {} : { unjudged }) };
};

/** B, A, B — each B leg between two snapshots of A's rows — and A's record with the verdict on it. */
export async function proveTenant(plan: TenantAttack): Promise<ExerciseRecord> {
  const marks = huntedMarks(plan.taint, plan.input);
  const findings: TenantFinding[] = [];
  const unwritten = tenantlessReason(plan, marks);
  const user = userIn(plan.framework);
  const hunted = huntedUser(plan.framework);
  const named = new Set<string>();
  const legs: CallSources[] = [];
  let swept: string | undefined;
  // What `sweepReason` would credit, had the leg opened a scope: the leak's fix is that scope.
  const undeclared = plan.sweep && plan.tenantless && marks.length === plan.taint.marks.length;
  /** B's call, between two snapshots unless the write half is skipped: then none is read. */
  const watched = async (name: TenantLeg): Promise<LegAnswer> => {
    if (unwritten !== undefined) return plan.attack(name);
    const before = await plan.snapshot(plan.taint.rows);
    const rowBefore = await user?.stored();
    const answer = await plan.attack(name);
    const after = await plan.snapshot(plan.taint.rows);
    findings.push(...crossedWrites(name, plan.taint, before, after));
    if (user !== undefined && (await user.stored()) !== rowBefore) {
      const crossed = { code: 'X_TENANT_WRITE_CROSSED', leg: name, table: USERS_TABLE } as const;
      findings.push({ ...crossed, id: user.id, users: true });
    }
    return answer;
  };
  const leg = async (name: TenantLeg): Promise<void> => {
    const answer = await watched(name);
    for (const table of answer.framework ?? []) named.add(table);
    if (answer.sources !== undefined) legs.push(answer.sources);
    if (plan.public !== undefined) return;
    const sweep = sweepReason(plan, answer, marks);
    if (sweep !== undefined) swept = sweep;
    else if (undeclared) findings.push(...leaksIn(name, answer, marks).map(asSweep));
    else {
      const found = leaksIn(name, answer, marks);
      const theirs = userMarks(hunted, name, plan.read);
      findings.push(...found, ...usersIn(name, answer, theirs, plan.input, found));
    }
  };
  await leg('before');
  const control = await plan.control();
  await leg('after');
  const skipped = [swept, unwritten].filter((reason) => reason !== undefined);
  for (const table of control.framework ?? []) named.add(table);
  return {
    ...control.record,
    tenant: verdictOf(plan, control, findings, skipped, [...named], legs),
  };
}
