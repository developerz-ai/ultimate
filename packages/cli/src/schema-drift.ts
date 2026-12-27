// Single responsibility: the drift a hash cannot see — what the app's entities declare NOW against
// the schema the newest migration wrote down. No database, so the gate runs it in a CI with nothing
// listening, exactly as the source-hash half does.
//
// It exists because the hash half compares a schema-source hash to a `.hash` sidecar and never
// reads what the migration RECORDED: `dummy/social-media-clone` sat green on `drift` while nine
// declared CHECK constraints had never reached any database, and a squash produced a migration
// missing ten invariants and nine defaults with the gate green over it. Nothing that hashes source
// can see either, because the source did not move.

// why: Bun exposes no synchronous "does this path exist" primitive, and this is a probe rather
// than a read — `Bun.file().exists()` answers about a file where the question is about a directory.
import { existsSync } from 'node:fs';
// why: Bun ships no path joiner of its own, and this path is built to be probed, never opened.
import { join } from 'node:path';
import { errorDocsUrl, singleLine } from '@ultimat3/core';
import type { EntityDescriptionLike, UnrenderedDeclaration } from '@ultimat3/db';
import {
  brokenSnapshot,
  declaredSchema,
  migrationForked,
  recordRetired,
  snapshotOf,
  unrenderedOf,
} from '@ultimat3/db';
import { migrationFork } from '@ultimat3/db/schema-dump';
import { registeredEntities } from '@ultimat3/entity';
import { loadApp } from './app-load';
import { checkSourceDrift, DB_PACKAGE } from './drift';
import {
  appReplicaIdentity,
  type ReplicaIdentityWanted,
  wantedReplicaIdentity,
} from './drift-replica-identity';
import { MIGRATIONS_DIR, readMigrations } from './migrations';
import type { Finding } from './output';
import { findingFrom } from './output';
import { appRowSecurity, type RowSecurityWanted, rowSecurityFindings } from './row-security-wanted';
import { diffDeclaredSchema, type SchemaDifference } from './schema-diff';
import { type LostRule, lostRule } from './schema-drift-rule';
import { quoteArg } from './shell-quote';

/**
 * What the app declares, or `undefined` when the app would not load. Injected so this module's
 * rules are testable against hand-built descriptions with no app on disk, and so the ONE thing a
 * caller must never do — read a short registry as the whole schema — has a single seam.
 */
export type DeclaredEntities = (
  root: string,
) => Promise<readonly EntityDescriptionLike[] | undefined>;

/**
 * `undefined`, never a short list. A module that will not import leaves the registry missing the
 * entities it would have registered, and a short registry against a whole snapshot reads as "every
 * one of these tables was dropped" — a DROP per table, handed out as the fix, for a syntax error in
 * one file. `loadApp`'s findings are reported by the steps that own them.
 */
export const appEntities: DeclaredEntities = async (root) => {
  const app = await loadApp(root);
  if (app.findings.length > 0) return undefined;
  // What `x db gen` diffs: each entity's description, a covered implicit index already left out.
  return registeredEntities().map((entry) => entry.describe());
};

/**
 * `x db gen` is the repair for both directions — and it is the WRONG instruction while the
 * declaration holds something this generator cannot write down, because regenerating drops it
 * silently and the result is green. In that state the unrendered entry's own `fix:` is the
 * instruction: `@ultimat3/db` owns that wording, and a second one here would drift from it.
 */
interface Repair {
  /** One runnable command or one edit; a lost rule names its drop after it, for a rule removed on purpose. */
  readonly fix: string;
  /** Why this fix and not the obvious one, appended to the cause where the reader sees it. */
  readonly why?: string;
}

function repairFix(
  unrendered: readonly UnrenderedDeclaration[],
  difference: SchemaDifference,
  rules: readonly LostRule[],
): Repair {
  // The entry ABOUT this difference first, then any entry at all. Reading `unrendered[0]`
  // unconditionally meant that in any app carrying an unrendered DEFAULT, every difference —
  // a dropped CHECK included — was answered with the default's edit, which is an instruction for
  // a different problem in a different file.
  const named = unrendered.find(
    (entry) => entry.table === difference.table && entry.name === difference.name,
  );
  // The entry ABOUT this difference carries the edit that repairs it, so it is the whole answer.
  if (named !== undefined) return { fix: named.fix };
  // Otherwise `x db gen` is still unsafe — it would drop what the other entries name — but the
  // reader must NOT be handed a different declaration's edit as the instruction for this one.
  // Reading `unrendered[0]` did exactly that: a column default and an index each got
  // `invariant('org_slug_shape', …)`, an edit in another file about another rule.
  // No `x db gen` in this branch, and that is the point: while ANY declaration reaches no SQL,
  // regenerating drops it, so the command is the wrong instruction for every difference in the
  // app — not only for the one the entry names.
  const blocker = unrendered[0];
  if (blocker !== undefined) {
    return {
      fix: blocker.fix,
      why: `${blocker.table}.${blocker.name} reaches no SQL, so regenerating would drop it — repair that before recording ${difference.name}`,
    };
  }
  // A rule is declared again first, and dropped by whoever took it out on purpose: the other order
  // had a reader who had lost a check delete it (#1869). Every other difference answers with that
  // rule too, for the blocker's reason: one `x db gen`, whatever it is named, writes them all.
  const own = rules.find((one) => one.table === difference.table && one.name === difference.name);
  const rule = own ?? rules[0];
  if (rule !== undefined) {
    const others = rules.some((one) => one.declare !== rule.declare);
    const alone = others ? ', with every other rule reported here put back first' : '';
    return {
      fix: `${rule.declare}. Removed on purpose${alone}: x db gen ${quoteArg(`drop ${rule.name}`)}`,
      why:
        own !== undefined
          ? `${rule.holds}, and a drop lets in what it refused`
          : `x db gen writes every difference in one migration, so it would drop ${rule.name} too — settle that first`,
    };
  }
  // "record", not "add": one finding covers a declaration the migrations never carried AND one they
  // carry differently, so `add` would be a wrong migration name for half of them. `undeclared` runs
  // the DROP of a column, a table or an index no rule rides on, and the other branch — the
  // declaration may have been LOST rather than removed, which is the whole reason this direction is
  // its own finding — rides in the cause: a `fix:` is one command, and a `# or …` after it was a
  // shell comment nobody's paste would run.
  // The name can be read off a sidecar on disk, so the description is SINGLE-quoted: inside
  // double quotes `$(…)` and a backtick still run, inside single quotes nothing does, and the line
  // stays the one runnable command naming the real object.
  if (difference.direction === 'unmigrated') {
    const recorded = quoteArg(`record ${difference.name}`);
    return { fix: `x db gen ${recorded}` };
  }
  const dropped = quoteArg(`drop ${difference.name}`);
  return {
    fix: `x db gen ${dropped}`,
    why: `if ${difference.name} was lost rather than removed, re-declare it on the entity instead — this command drops it`,
  };
}

/**
 * Two directions, two codes, because they are two repairs. `unmigrated` means the database will
 * never get what the app declares; `undeclared` means the database holds what nothing declares.
 * One "drift" verdict over both teaches a reader neither.
 */
/** A table or view difference names it once: `table "customers" on table "customers"` did not. */
export const schemaDifferenceCause = (difference: SchemaDifference): string =>
  singleLine(
    difference.part === 'table' || difference.part === 'view'
      ? `${difference.part} "${difference.table}" ${difference.detail}`
      : `${difference.part} "${difference.name}" on table "${difference.table}" ${difference.detail}`,
  );

function findingFor(difference: SchemaDifference, repair: Repair): Finding {
  const { fix } = repair;
  const stated = schemaDifferenceCause(difference);
  const cause = repair.why === undefined ? stated : `${stated} — ${repair.why}`;
  return difference.direction === 'unmigrated'
    ? {
        code: 'X_DB_SCHEMA_UNMIGRATED',
        cause,
        fix,
        docs: errorDocsUrl('X_DB_SCHEMA_UNMIGRATED'),
        at: MIGRATIONS_DIR,
      }
    : {
        code: 'X_DB_SCHEMA_UNDECLARED',
        cause,
        fix,
        docs: errorDocsUrl('X_DB_SCHEMA_UNDECLARED'),
        at: MIGRATIONS_DIR,
      };
}

/**
 * One finding per difference, never one per table: each names one declaration and one edit, and a
 * grouped finding would hand a reader nine constraint names under one instruction.
 *
 * A forked chain answers first and alone (`X_MIGRATION_FORKED`).
 *
 * Three conditions are deliberately left to their own reporters, because each already has a code
 * and a remedy: an app with no `packages/db`, an app whose first migration has not been generated
 * (`checkSourceDrift`, `x db gen "initial"`), and a newest migration carrying no sidecar
 * (`X_MIGRATION_SNAPSHOT_MISSING`, whose two-branch fix is `@ultimat3/db`'s).
 */
export async function checkSnapshotDrift(
  root: string,
  declared: DeclaredEntities = appEntities,
  identity: ReplicaIdentityWanted = appReplicaIdentity,
  rowSecurity: RowSecurityWanted = appRowSecurity,
): Promise<readonly Finding[]> {
  if (!existsSync(join(root, DB_PACKAGE))) return [];
  const migrations = await readMigrations(root);
  const broken = brokenSnapshot(migrations);
  if (broken !== undefined) return [{ ...findingFrom(broken), at: MIGRATIONS_DIR }];
  // Ahead of the entities, and the only finding: the newest sidecar is the thing a fork makes wrong,
  // so every difference below would be measured against it and `x db gen 'record …'` would write
  // the second `create table` a replay refuses. It needs no entity, so a load failure hides nothing.
  const fork = migrationFork(migrations);
  if (fork !== undefined) {
    return [
      {
        ...findingFrom(migrationForked(fork)),
        at: MIGRATIONS_DIR,
      },
    ];
  }
  const entities = await declared(root);
  if (entities === undefined) return [];
  if (migrations.length === 0) return [];
  const recorded = declaredSchema(migrations);
  if (recorded === undefined) return [];
  // Read only over a WHOLE registry (`entities` is `undefined` otherwise), the rule `x db gen`
  // states for the same call: a short one makes every subscribed name in the missing module a typo.
  const wanted = wantedReplicaIdentity(identity, new Set(entities.map((entity) => entity.table)));
  if ('finding' in wanted) return [wanted.finding];
  // `recordRetired`, the step `x db gen` takes after `snapshotOf`: a retired column stays on the
  // record though no entity declares it, and that is the design rather than a difference.
  // Its own code, ahead of the generic diff: a flipped flag moves no entity and no source hash.
  const policies = rowSecurityFindings(entities, recorded, await rowSecurity(root));
  const current = recordRetired(snapshotOf(entities, wanted.tables), entities, recorded);
  const differences = diffDeclaredSchema(current, recorded);
  if (differences.length === 0) return policies;
  // `recorded` and not the entities alone: whether an `assert` is a LOSS depends on whether a
  // migration recorded a CHECK for it, which only the sidecar knows.
  const unrendered = unrenderedOf(entities, recorded);
  const sides = { declared: current, recorded, entities };
  const rules = differences.flatMap((difference) => lostRule(difference, sides) ?? []);
  return [
    ...policies,
    ...differences.map((difference) =>
      findingFor(difference, repairFix(unrendered, difference, rules)),
    ),
  ];
}

/**
 * The whole no-database drift answer, for the gate step and for `x doctor` — one composition, so
 * the two can never disagree about an app.
 *
 * The source hash STAYS, and it runs second. It catches a class this comparison cannot see at all:
 * a seed, a repo helper or a TS-only invariant moving under `packages/db/src` with no physical
 * schema behind it, which is what `reconcileSchemaHash` exists to re-record. It is suppressed when
 * the snapshot half found something, because both then answer one condition and only one of them
 * is an instruction — `schema hashes to 3f2a, newest migration recorded 91bc` names no constraint,
 * no column and no table.
 */
export async function checkMigrationDrift(
  root: string,
  declared: DeclaredEntities = appEntities,
  hashDrift: (root: string) => Promise<readonly Finding[]> = checkSourceDrift,
  identity: ReplicaIdentityWanted = appReplicaIdentity,
  rowSecurity: RowSecurityWanted = appRowSecurity,
): Promise<readonly Finding[]> {
  const snapshot = await checkSnapshotDrift(root, declared, identity, rowSecurity);
  if (snapshot.length > 0) return snapshot;
  return hashDrift(root);
}
