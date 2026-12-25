// `diffManifest` — the contract diff `x verify` gates on. This file is the orchestrator: one
// classifier per section, in `diff-*.ts` beside it, and every section of `Manifest` reaches
// exactly one of them.
//
// `x verify` fails on a breaking change without a major version bump. Additive and internal
// changes never fail, which is what makes the gate credible enough to leave on. The three kinds
// are defined in `diff-change.ts`.
//
// EVERY section is read. Two of them were not until 2026-08 — `tasks` and `errorCodes`, alongside
// ten unclassified fields — so deleting every scheduled task and every error code reported
// `[{ kind: 'internal', path: 'buildId' }]` and passed. `diff.test.ts` walks `ARRAY_SECTIONS` and
// fails on a section nothing here classifies.

import { diffAdmins } from './diff-admin';
import type { ManifestChange } from './diff-change';
import { diffNamedSet } from './diff-change';
import { diffChannels } from './diff-channels';
import { diffConsumers } from './diff-consumers';
import { diffEntities } from './diff-entities';
import { diffMounts } from './diff-mounts';
import { diffActions, diffQueries } from './diff-operations';
import { ruleLabels } from './diff-policy';
import { diffErrorCodes, diffPolicies } from './diff-registries';
import { diffRoutes } from './diff-routes';
import { diffSubjects } from './diff-subjects';
import { diffJobs, diffTasks } from './diff-work';
import type { Manifest } from './schema';

export type { ChangeKind, ManifestChange, PageExposure } from './diff-change';

export interface ManifestDiff {
  readonly changes: readonly ManifestChange[];
  readonly breaking: readonly ManifestChange[];
  readonly additive: readonly ManifestChange[];
  readonly internal: readonly ManifestChange[];
  /**
   * The changes that open a page: its gate gone or loosened, or one visitor's page a shared cache
   * may now keep. Never breaking — nothing that worked stops — and so listed apart, for a caller
   * that has to say it louder than the additive change it is. `diffManifest` always lists them,
   * empty or not; optional for a diff written by hand.
   */
  readonly exposed?: readonly ManifestChange[];
  /**
   * The policies that moved in a way the manifest cannot judge: neither breaking nor additive, and
   * `internal` for want of a better word. Listed apart, and always listed, as `exposed` is.
   */
  readonly undecided?: readonly ManifestChange[];
  /**
   * The breaks a 33.x gate says and does not refuse: 33.2.0 passed them without a word. `internal`
   * until the next major. Always listed, as `exposed` is.
   */
  readonly deferred?: readonly ManifestChange[];
  readonly hasBreaking: boolean;
}

export function diffManifest(before: Manifest, after: Manifest): ManifestDiff {
  const changes: ManifestChange[] = [];

  if (before.manifestVersion !== after.manifestVersion) {
    changes.push({
      kind: 'breaking',
      path: 'manifestVersion',
      detail: `manifest shape ${before.manifestVersion} -> ${after.manifestVersion}`,
    });
  }
  if (before.buildId !== after.buildId) {
    changes.push({ kind: 'internal', path: 'buildId', detail: 'content changed' });
  }

  changes.push(...diffActions(before.actions, after.actions));
  changes.push(...diffQueries(before.queries, after.queries));
  // `?? []`: a file written before channels were projected carries none, which is not a removal.
  changes.push(...diffChannels(before.channels ?? [], after.channels ?? []));
  // The same `?? []`, for the same reason: no `admin` key is a file older than the section.
  changes.push(...diffAdmins(before.admin ?? [], after.admin ?? []));
  // The same `?? []`, and on the `after` side too: the key is absent there when the last mount left.
  changes.push(...diffMounts(before.mounts ?? [], after.mounts ?? []));
  changes.push(...diffRoutes(before.routes, after.routes));
  changes.push(...diffJobs(before.jobs, after.jobs));
  changes.push(...diffTasks(before.tasks, after.tasks));
  // `mounts`' `?? []` on both sides: the key is absent before the first consumer and after the last.
  changes.push(...diffConsumers(before.consumers ?? [], after.consumers ?? []));
  changes.push(...diffSubjects(before.subjects ?? [], after.subjects ?? []));
  changes.push(...diffEntities(before.entities, after.entities));
  // Both registries list each rule's label beside the permissions, and a label is judged with the
  // operation that carries it: `and(a, b)` leaving the list is not a permission removed.
  const labels = ruleLabels(
    [before, after].flatMap((one) => [...one.actions, ...one.queries, ...(one.channels ?? [])]),
  );
  const policies = (one: Manifest) => one.policies.filter((p) => !labels.has(p.permission));
  const permissions = (one: Manifest) => one.permissions.filter((name) => !labels.has(name));
  changes.push(...diffPolicies(policies(before), policies(after)));
  changes.push(...diffErrorCodes(before.errorCodes, after.errorCodes));
  changes.push(...diffNamedSet('permissions', permissions(before), permissions(after)));
  changes.push(...diffNamedSet('locales', before.locales, after.locales, 'additive'));

  const sorted = [...changes].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const breaking = sorted.filter((c) => c.kind === 'breaking');
  return {
    changes: sorted,
    breaking,
    additive: sorted.filter((c) => c.kind === 'additive'),
    internal: sorted.filter((c) => c.kind === 'internal'),
    exposed: sorted.filter((c) => c.exposes !== undefined),
    undecided: sorted.filter((c) => c.undecided === true),
    deferred: sorted.filter((c) => c.deferred === true),
    hasBreaking: breaking.length > 0,
  };
}

/** One line per change, `--json`-free, for a terminal summary. */
export function formatDiff(diff: ManifestDiff): readonly string[] {
  return diff.changes.map((c: ManifestChange) => `${c.kind.padEnd(8)} ${c.path}: ${c.detail}`);
}
