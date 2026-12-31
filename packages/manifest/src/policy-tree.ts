// A policy's structure as the manifest carries it: which permissions are joined by `and`, which by
// `or`. The label beside it is written for people, and the flat permission list names what the rule
// mentions without saying whether a caller needs all of it or any of it, so neither can say
// whether a change refuses someone.

/**
 * A permission; `true` for `allow()`, `false` for `deny()` and `'signed-in'` for `signedIn()`; or
 * clauses joined. The condition a
 * `can()` may carry is code and is not here: two rules that differ only in it read the same.
 */
export type PolicyTree =
  | string
  | boolean
  | { readonly and: readonly PolicyTree[] }
  | { readonly or: readonly PolicyTree[] }
  | { readonly not: PolicyTree };

/** `signedIn()`'s label. No permission is spelled so: each one is `resource:verb`. */
const SIGNED_IN = 'signed-in';

/** The fields of a `Policy` this reads, so every `Policy<I, R>` satisfies it whatever its arguments. */
interface PolicyNode {
  readonly kind: string;
  readonly label: string;
  readonly permissions: readonly string[];
  readonly children: readonly PolicyNode[];
}

/** What the fact of an action, a query or a channel says of its policy. */
export interface PolicyBearing {
  /**
   * The policy's DISPLAY label — `post:publish` for a bare `can()`, but
   * `and(post:publish, org:administer)` for a composite. Read `permissions` to ask which grants a
   * policy actually asserts; matching on this string reports every composite as enforcing nothing.
   */
  readonly policy: string | null;
  /** Every permission the policy asserts, flattened through the combinators, deduped and sorted. */
  readonly permissions: readonly string[];
  /**
   * How those permissions are joined: `{ "or": ["org:read", "connector:manage"] }`, with `true` for
   * an `allow()` and `false` for a `deny()`. What the contract diff judges a moved policy on.
   * Absent in a file older than the field, and when the other two are read back as the rule: one
   * permission, `allow()`, `deny()`. Only nearly always, since a label is text for people: an
   * `allow('deny(x)')` reads back as the `deny` it is worded like, and a `deny()` whose reason holds
   * a stray bracket as nothing. `null` for a policy the app built without the framework's combinators.
   */
  readonly policyTree?: PolicyTree | null;
}

/** `null` for a rule this package has no word for: a `Policy` an app wrote itself. */
function treeOf(policy: PolicyNode): PolicyTree | null {
  if (policy.kind === 'permission') {
    // The one that names no permission is a person signed in, `signedIn()`, known by its label.
    return policy.permissions[0] ?? (policy.label === SIGNED_IN ? SIGNED_IN : null);
  }
  if (policy.kind === 'allow') return true;
  if (policy.kind === 'deny') return false;
  const clauses = policy.children.map(treeOf);
  if (!clauses.every((clause) => clause !== null)) return null;
  if (policy.kind === 'and') return { and: clauses };
  if (policy.kind === 'or') return { or: clauses };
  const [negated] = clauses;
  return policy.kind === 'not' && negated !== undefined ? { not: negated } : null;
}

/**
 * The `policyTree` key of an operation's fact. Written only when the label and the permissions do
 * not say the whole rule already, so a manifest with no composite rule keeps its bytes.
 */
export function policyTreeFact(policy: PolicyNode | undefined): Pick<PolicyBearing, 'policyTree'> {
  if (policy === undefined) return {};
  const tree = treeOf(policy);
  // Beside its label and an empty list, `signedIn()` would read back as `allow()`.
  const said = typeof tree === 'boolean' || (typeof tree === 'string' && tree !== SIGNED_IN);
  return said ? {} : { policyTree: tree };
}

/** `fact`'s rule, or `undefined` when the file does not say it in a form that can be compared. */
export function readPolicyTree(fact: PolicyBearing): PolicyTree | undefined {
  // A file off disk: the type above is what a build wrote, never what a hand edit left.
  const tree: unknown = fact.policyTree;
  if (tree !== undefined) return isPolicyTree(tree) ? tree : undefined;
  const permissions: unknown = fact.permissions;
  if (!isTextList(permissions)) return undefined;
  return fact.policy === null ? { and: permissions } : treeOfLabel(fact.policy, permissions);
}

/** Every permission the tree names, once per place it is asked for. */
export function namesIn(tree: PolicyTree): readonly string[] {
  if (typeof tree === 'string') return [tree];
  if (typeof tree === 'boolean') return [];
  if ('not' in tree) return namesIn(tree.not);
  return ('and' in tree ? tree.and : tree.or).flatMap(namesIn);
}

const isTextList = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === 'string');

function isPolicyTree(value: unknown): value is PolicyTree {
  if (typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value !== 'object' || value === null) return false;
  const { and, or, not } = value as Readonly<Record<string, unknown>>;
  if (not !== undefined) return isPolicyTree(not);
  const clauses = and ?? or;
  return Array.isArray(clauses) && clauses.every(isPolicyTree);
}

const JOINED = /^(and|or|not|deny)\((.*)\)$/s;

/**
 * The rule read back out of its label, for a manifest written before the tree was: every label the
 * policy package builds is `and(…)`, `or(…)`, `not(…)`, `deny(…)`, a permission or an `allow()`'s
 * own text. Believed only when it names every permission listed beside it. Counting them settles
 * that: `parsed` reads a clause the list lacks as an `allow()`'s text, so no other name can be in the
 * tree. A `deny()` whose reason holds a stray bracket does not come apart, and answers `undefined`.
 */
function treeOfLabel(label: string, permissions: readonly string[]): PolicyTree | undefined {
  // No combinator: `allow()` lists nothing, and anything else asks for what it lists.
  if (!JOINED.test(label)) return { and: permissions };
  const tree = parsed(label, new Set(permissions));
  if (tree === undefined) return undefined;
  const named = new Set(namesIn(tree));
  return named.size === new Set(permissions).size ? tree : undefined;
}

function parsed(label: string, permissions: ReadonlySet<string>): PolicyTree | undefined {
  const [, join, inner = ''] = JOINED.exec(label) ?? [];
  if (join === undefined) return permissions.has(label) ? label : true;
  const parts = clausesOf(inner);
  if (parts === undefined) return undefined;
  if (join === 'deny') return false;
  const clauses = parts.map((part) => parsed(part, permissions));
  if (!clauses.every((clause) => clause !== undefined)) return undefined;
  if (join === 'and') return { and: clauses };
  if (join === 'or') return { or: clauses };
  const [negated] = clauses;
  return negated === undefined || clauses.length > 1 ? undefined : { not: negated };
}

/** `text` cut at the commas outside every bracket; `undefined` when its brackets do not pair. */
function clausesOf(text: string): readonly string[] | undefined {
  const clauses: string[] = [];
  let depth = 0;
  let start = 0;
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at];
    if (char === '(') depth += 1;
    else if (char === ')') depth -= 1;
    else if (depth === 0 && text.startsWith(', ', at)) {
      clauses.push(text.slice(start, at));
      start = at + 2;
    }
    if (depth < 0) return undefined;
  }
  return depth === 0 ? [...clauses, text.slice(start)] : undefined;
}
