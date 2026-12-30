// Single responsibility: make a read's source answer to its policy. A `scoped()` predicate is
// composed in BEFORE the page is cut, so hidden rows never shorten a page; and the JS rule, the
// authority, is asked about every row a scoped or a `live: true` source returns (`RuleChecked`,
// `ruleCheckOf`, `page-window.ts`). A tree (`or`/`via`) is read by `scope-tree.ts`.
import { decidesWithoutRow, policyScope } from '@ultimat3/policy';
import type { KindOf } from './column-kinds';
import { compoundIn, kindsOf } from './column-kinds';
import { QueryScopeUncomposableError } from './errors';
import { warnLiveTextRange } from './live-range';
import type { QueryPolicy, QuerySubject, QuerySurface } from './policy-gate';
import { queryRowAdmitted } from './policy-gate';
import { warnScopeAfterCut } from './policy-warnings';
import { RowTally } from './row-tally';
import { conjuncts, filterOf, isTree } from './scope-tree';
import type { Filter, QueryShape, SeekKey } from './shape';
import { isNull, matchesFilters } from './shape';
import type { SqlSource, SqlText } from './source';
import { assertCarries, Builder } from './source';

/** What decides, besides a scope, whether the rule is asked about each row this read returns. */
export interface RowRule {
  /** Declared `live: true`: the subscription asks it per row, so every other surface does too. */
  readonly live: boolean;
  /** Called right before the rule is asked about the rows of a read that may be kept (`Asker.look`). */
  readonly asking: (() => void) | undefined;
}

/**
 * Whether the rule is asked about each row of a read: of a scoped one, and of a live one unless the
 * framework built all of the rule and hands no part of it a row. Never decided by watching it run.
 */
export const asksPerRow = (policy: QueryPolicy, live: boolean): boolean =>
  policy.scope !== undefined || (live && !decidesWithoutRow(policy));

/**
 * `source` narrowed by the policy's scope for `subject.actor`. With no scope it is `source` itself,
 * under the rule when the read is live and its rule may decide about rows. A condition becomes an
 * ordinary `.compare()` filter, so it reaches the SQL text, the live matcher's shape and a
 * provider's `RowWindow.filters` exactly as a `.where()` would; an `or` group or a `via` hop
 * becomes a node (`whereNode`), handed to a provider on `RowWindow.nodes`.
 *
 * Refused (`X_QUERY_SCOPE_UNCOMPOSABLE`) rather than guessed: a tree on a LIVE read (the matcher's
 * shape is flat), and a `via` over a list of rows, which has no statement to push the hop into.
 */
export function composeScope(
  source: SqlSource<object>,
  policy: QueryPolicy,
  subject: QuerySubject,
  surface: QuerySurface,
  rule: RowRule,
): SqlSource<object> {
  const scope = policyScope(policy, subject.actor, subject.query);
  const checked = (unchecked: SqlSource<object>): SqlSource<object> =>
    new RuleChecked(unchecked, policy, subject, surface, rule.live, rule.asking);
  if (scope === undefined) return asksPerRow(policy, rule.live) ? checked(source) : source;
  const nodes = scope.flatMap(conjuncts);
  // Every row of the read is in scope, so nothing is asked of the source: one an app wrote will do.
  if (nodes.length === 0) return checked(source);
  if (!(source instanceof Builder)) throw new QueryScopeUncomposableError(subject.query);
  const narrowed = nodes.reduce<Builder<object>>((builder, node) => {
    if (!('column' in node)) return builder.whereNode(node, subject.query);
    const filter = filterOf(node);
    return builder.compare(filter.column, filter.op, filter.value);
  }, source);
  if (isTree(nodes) && surface === 'live') {
    throw new QueryScopeUncomposableError(subject.query, 'live');
  }
  if (narrowed.needsProvider && !narrowed.provides) {
    throw new QueryScopeUncomposableError(subject.query, 'rows');
  }
  return checked(narrowed);
}

/**
 * Refuses a live subscriber whose scope no row can be asked about: an `or`/`via` tree, as
 * `composeScope` refuses it, and a condition on a whole money or an array (`unanswerable`). The shared
 * window composes no scope, so the subscriber is where it is asked. Never of the query, at
 * registration: a scope is a function of the actor, and an admin's may be `[]`.
 *
 * Without a `relation` a condition is judged by its value alone.
 */
export function assertLiveScope(
  policy: QueryPolicy,
  subject: ScopeSubject,
  relation: ReadRelation = UNDECLARED,
): void {
  warnLiveTextRange(subject.query, relation.name, liveConditions(policy, subject, relation));
}

/** Whose scope, and the query it narrows. */
type ScopeSubject = Pick<QuerySubject, 'actor' | 'query'>;

/** What a window reads its rows from: the relation's name and its declared column kinds. */
export interface ReadRelation {
  readonly name: string;
  readonly kindOf: KindOf;
  /** A column that holds several values (a money, an array): no comparison in memory answers it. */
  readonly isCompound: (column: string) => boolean;
}

/** A relation nothing declares: two of its values compare by what they are. */
const UNDECLARED: ReadRelation = {
  name: 'undeclared',
  kindOf: () => undefined,
  isCompound: () => false,
};

/** Resolved once per window: the kinds are a scan of the registry (`kindsOf`). */
export const readRelation = (name: string): ReadRelation => ({
  name,
  kindOf: kindsOf(name),
  isCompound: compoundIn(name),
});

/**
 * Whether one row of a SHARED live window meets this subscriber's scope: the conditions a read
 * composes as filters, by the filters' own check. The window is built with no subject, so this is
 * where the socket is narrowed as HTTP is. Asked per row and never kept: a scope may name the time.
 * Refused for what `assertLiveScope` refuses, and for a column the row lacks, as the composed read does.
 *
 * `cutAt` is the `.limit()` a read of the window was cut at. The cut comes before any scope there, so a
 * row out of this one may stand in the place of one within it: said once per query.
 */
export function inLiveScope(
  policy: QueryPolicy,
  subject: ScopeSubject,
  row: object,
  relation: ReadRelation,
  cutAt?: number,
): boolean {
  const conditions = liveConditions(policy, subject, relation);
  assertCarries(
    relation.name,
    row,
    conditions.map((condition) => condition.column),
  );
  const within = matchesFilters(row, conditions, relation.kindOf);
  if (!within && cutAt !== undefined) warnScopeAfterCut(subject.query, policy, cutAt);
  return within;
}

const liveConditions = (
  policy: QueryPolicy,
  subject: ScopeSubject,
  relation: ReadRelation,
): readonly Filter[] =>
  (policyScope(policy, subject.actor, subject.query) ?? []).flatMap(conjuncts).map((node) => {
    if (!('column' in node)) throw new QueryScopeUncomposableError(subject.query, 'live');
    const filter = filterOf(node);
    if (unanswerable(filter, relation)) {
      throw new QueryScopeUncomposableError(subject.query, 'compound', filter.column);
    }
    return filter;
  });

/**
 * Whether a comparison in memory would answer this condition by reference, or by the text of an
 * object, where the database compares the values. A NULL is always answered; `jsonb` is equal by value
 * and has an order only the database knows.
 */
const unanswerable = ({ column, op, value }: Filter, relation: ReadRelation): boolean => {
  const asked: readonly unknown[] = op === 'in' && Array.isArray(value) ? value : [value];
  const present = asked.filter((each) => !isNull(each));
  if (present.length === 0) return false;
  if (relation.isCompound(column)) return true;
  if (relation.kindOf(column) === 'jsonb') return op !== '=' && op !== '!=' && op !== 'in';
  return present.some((each) => typeof each === 'object' && !(each instanceof Date));
};

/**
 * A rule-checked source taken apart: the read BEFORE the rule, and the rule itself. A page needs
 * both — where it ends and whether more follow come from the rows the source read, or a dropped
 * probe row ended a listing that had rows left.
 */
export interface RuleCheck {
  readonly unchecked: SqlSource<object>;
  /**
   * The read's own `.limit()` bounds what a page may cost, as a live read's always does: the page is
   * cut from the whole read, and its cursor is then about served rows alone.
   */
  readonly bounded: boolean;
  /** `tally` is the read's own: `settle` it with the rows once the last one was asked about. */
  admits(row: object, tally: RowTally): boolean;
}

/** The rule and its unchecked source, when the rule is asked per row; `null` otherwise. */
export function ruleCheckOf(source: SqlSource<object>): RuleCheck | null {
  return source instanceof RuleChecked ? source : null;
}

/**
 * The source with the rule run per returned row. Survives `seek()` and `total()` — the page and the
 * live window are built from those, and a check lost there is a check never run. Each is absent
 * where the source has none, because its readers take that absence as an answer.
 */
class RuleChecked implements SqlSource<object>, RuleCheck {
  readonly total?: () => SqlSource<object>;
  readonly seek?: (after: SeekKey | null, limit: number) => SqlSource<object>;

  constructor(
    readonly unchecked: SqlSource<object>,
    private readonly policy: QueryPolicy,
    private readonly subject: QuerySubject,
    private readonly surface: QuerySurface,
    readonly bounded: boolean,
    private readonly asking: (() => void) | undefined,
  ) {
    const { total, seek } = unchecked;
    if (total !== undefined) this.total = () => this.wrap(total.call(unchecked));
    if (seek !== undefined) {
      this.seek = (after, limit) => this.wrap(seek.call(unchecked, after, limit));
    }
  }

  toSQL(): SqlText {
    return this.unchecked.toSQL();
  }

  shape(): QueryShape {
    return this.unchecked.shape();
  }

  async execute(): Promise<readonly object[]> {
    const rows = await this.unchecked.execute();
    // A rule answers at once (`non-answer.ts` in `@ultimat3/policy`), so all rows are of this one step.
    // A page asks through `admits` instead, and says nothing: no store keeps a page.
    this.asking?.();
    const tally = new RowTally();
    return tally.settle(rows.filter((row) => this.admits(row, tally)));
  }

  admits(row: object, tally: RowTally): boolean {
    return queryRowAdmitted(this.policy, { ...this.subject, row }, this.surface, tally);
  }

  private wrap(unchecked: SqlSource<object>): RuleChecked {
    const { policy, subject, surface, bounded, asking } = this;
    return new RuleChecked(unchecked, policy, subject, surface, bounded, asking);
  }
}
