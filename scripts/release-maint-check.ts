// `release-maint.ts --check`: whether every superseded major inside its window has its lane — the
// branch on origin, `maint-<major>` on npm. The same rule as the health checkup's `maint-lane` row,
// read with git and the registry alone, so a session or a workflow job with no `gh` can ask it.

// why: the LEAF module, never the `@ultimat3/cli` barrel — a guard must not link the whole tree.
import { quoteArg } from '../packages/cli/src/shell-quote';
import { maintLaneFindings } from './lib/health-maint';
import type { ScriptResult } from './lib/log';
import { maintWindows, windowOpen } from './lib/release-maint';
import { lookup, REQUEST_TIMEOUT_MS } from './registry-audit';
import type { MaintLaneSeams } from './release-maint';

const CHECK = 'bun run scripts/release-maint.ts --check --json';
/** In every lockstep release: its dist-tags are the release's. */
const TAG_SOURCE = '@ultimat3/core';
const HEADS = ['ls-remote', '--heads', 'origin', 'refs/heads/release/*'];

const unread = (code: string, cause: string, fix: string): ScriptResult => ({
  ok: false,
  script: 'release-maint',
  summary: 'cannot tell which maintenance lanes exist',
  findings: [{ code, cause, fix, at: 'scripts/release-maint.ts' }],
});

export async function maintCheckResult(
  seams: Pick<MaintLaneSeams, 'changelog' | 'today' | 'git' | 'fetch'>,
): Promise<ScriptResult> {
  const heads = await seams.git(HEADS);
  if (!heads.ok) {
    return unread(
      'X_MAINT_LANE_REFUSED',
      'git ls-remote could not read origin, so which release/* branches exist is unknown',
      `git ls-remote --heads origin 'refs/heads/release/*'   # then: ${CHECK}`,
    );
  }
  const found = await lookup(TAG_SOURCE, seams.fetch, REQUEST_TIMEOUT_MS);
  if (found.kind !== 'found') {
    return unread(
      'X_REGISTRY_UNREACHABLE',
      `npm named no dist-tags for ${TAG_SOURCE}, so which maint-* tags exist is unknown`,
      `npm view ${quoteArg(TAG_SOURCE)} dist-tags --json   # then: ${CHECK}`,
    );
  }
  const branches = heads.output.split('\n').flatMap((line) => {
    const ref = line.trim().split(/\s+/)[1];
    return ref === undefined ? [] : [ref.replace(/^refs\/heads\//, '')];
  });
  const distTags: Record<string, string> = {};
  for (const [tag, version] of Object.entries(found.packument['dist-tags'] ?? {})) {
    if (typeof version === 'string') distTags[tag] = version;
  }
  const windows = maintWindows(seams.changelog);
  const open = windows.filter((window) => windowOpen(window, seams.today));
  const findings = maintLaneFindings({ windows, today: seams.today, branches, distTags });
  const owed = open.map((window) => `${window.major}.x until ${window.closesOn}`).join(', ');
  return {
    ok: findings.length === 0,
    script: 'release-maint',
    summary:
      findings.length === 0
        ? `every maintenance lane owed is in place: ${owed || 'none is owed'}`
        : `${findings.length} finding(s) over the lanes owed: ${owed || 'none is owed'}`,
    findings,
    data: { today: seams.today, open },
  };
}
