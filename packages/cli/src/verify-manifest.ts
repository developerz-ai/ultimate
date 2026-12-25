// The `manifest` gate step: every committed file an agent reads, against the code it describes, and
// the declarations no other step sees registered. Split from `verify-checks.ts` (at its ceiling),
// whose list names it: this is the step a new rider on that question joins.

// why: Bun ships no path-join primitive.
import { join } from 'node:path';
import { APP_CONFIG_FILE } from '@ultimat3/core';
import { AGENTS_MD_FILENAME } from '@ultimat3/manifest';
import { checkAgentsMd } from './app-agents-md';
import { envExampleFindings } from './app-env';
import { kitVerdict } from './app-kit-disk';
import { appManifest } from './app-manifest';
import { readJobBudgetFindings } from './job-budget';
import { unregisteredJobFindings } from './job-registration';
import { withLoadFindings } from './load-findings';
import {
  hasCommittedContract,
  manifestMissingFindings,
  manifestStaleness,
} from './manifest-staleness';
import { mcpLockFindings } from './mcp-lock-findings';
import type { Finding } from './output';
import { queryRefWarnings } from './query-ref-drift';
import { retainUnsweptFindings } from './retain-sweep';
import { unknownToolGateFindings } from './tool-gate-names';
import { floorProblemFindings, readVerifyFloor } from './verify-floor';
import { mcpMountFindings } from './verify-mcp-mount';
import { nativeFormWarnings } from './verify-native-form';
import { roleLoadFindings } from './verify-role-load';
import type { VerifyStep } from './verify-step';
import { hostFindings } from './verify-step';

export const manifestStep: VerifyStep = {
  name: 'manifest',
  summary: 'the files an agent reads: generated facts, hand-written conventions, the env example',
  // No `applies`. The drift half has nothing to compare against until `x manifest` has run
  // once, and says so by finding nothing — but `AGENTS.md` is required of every repo the gate
  // runs in, so the step always has a question to answer and must never report as skipped.
  //
  // `.env.example` joins this step rather than becoming one of its own: the question is the same
  // one — "does a committed, generated file still describe the code?" — and the step list is the
  // definition of shippable, so it grows only when a genuinely new question needs asking.
  //
  // `x.verify.json` is here for that same question and no other: this step judges the floor
  // FILE, `runVerify` judges the suites against it. A name the gate does not run can never
  // vanish, so a typo in the floor covers nothing — which is the false green the floor exists to
  // close, and it is only visible if something reads the file for its own sake.
  async run(ctx) {
    // The floor is read FIRST: it is where a repository declares its own `AGENTS.md` budget,
    // and reading it after the check would enforce the default on a repo that raised it.
    const floor = await readVerifyFloor(ctx.root);
    const agents = await checkAgentsMd(ctx.root, floor?.agentsMdMaxBytes);
    // The app's load failures, once, here — every other step that loaded it points at this one.
    const app = await Bun.file(join(ctx.root, APP_CONFIG_FILE)).exists();
    // Started first and awaited last: it is a child process, and it runs beside the rest.
    const roleLoad = app ? roleLoadFindings(ctx.root, ctx.runner) : Promise.resolve([]);
    const drift = await driftFindings(ctx.root);
    // The agent kit, beside `AGENTS.md`: a managed file missing or edited is X_KIT_DRIFT, and an
    // absent marker is X_KIT_DRIFT too (`app-kit.ts`). An app only — the framework monorepo ships
    // the kit, it holds none.
    const kit = app ? await kitVerdict(ctx.root) : undefined;
    // Every `mcpTools()` against `tools.lock.json`: the `x mcp lock --check` of each, at once.
    const remote = app ? await mcpLockFindings(ctx.root) : { findings: [], warnings: [] };
    const findings = [
      ...(app ? await withLoadFindings(ctx.root, drift) : drift),
      // An app only: the framework monorepo declares no `defineApi`, so it has no list to be in.
      ...(app
        ? [
            ...(await unregisteredJobFindings(ctx.root)),
            ...(await retainUnsweptFindings(ctx.root)),
            ...(await readJobBudgetFindings(ctx.root)),
            // `ai.mcp.expose: true` and no mounted `POST /mcp`: what every boot only logged.
            ...(await mcpMountFindings(ctx.root)),
            ...(await unknownToolGateFindings(ctx.root)),
            ...remote.findings,
          ]
        : []),
      // What a worker never registers: a declaration beside a component the API index does not
      // import (`verify-role-load.ts`). The boot checks jobs and tasks only, and only at boot.
      ...(await roleLoad),
      ...(await envExampleFindings(ctx.root)),
      ...floorProblemFindings(floor),
      ...agents.findings,
      ...(kit?.findings ?? []),
      ...(await hostFindings(ctx, 'manifest')),
    ];
    // Warnings are not findings: `AGENTS.md` tabulating a route table is a smell a human
    // judges, not a build error. They ride in `output`, which `--json` carries verbatim.
    const output = [
      ...agents.warnings.map((warning) => `${AGENTS_MD_FILENAME}: ${warning}`),
      ...remote.warnings,
    ];
    // A `<form method="post">` to an action with no `native`, a client ref its query contradicts:
    // advice on `main` — a refusal would redden an app that passed yesterday (X_BREAKING_ON_MAIN).
    const warnings = app
      ? [...(await nativeFormWarnings(ctx.root)), ...(await queryRefWarnings(ctx.root))]
      : [];
    return {
      ok: findings.length === 0,
      findings,
      ...(output.length === 0 ? {} : { output: output.join('\n') }),
      ...(warnings.length === 0 ? {} : { warnings }),
    };
  },
};

/**
 * The committed generated files against the code — `x manifest --check`'s check, through its
 * function. With no committed contract there is nothing to load an app for: an app root is told
 * its manifest is missing, and the framework monorepo (which has neither file) is told nothing.
 */
async function driftFindings(root: string): Promise<readonly Finding[]> {
  if (!hasCommittedContract(root)) return manifestMissingFindings(root);
  const { manifest, findings } = await appManifest(root);
  // A module that did not load leaves the registries half-filled: the committed files then read as
  // stale, and `x manifest`, the fix that says so, refuses until the module loads.
  if (findings.length > 0) return findings;
  return manifestStaleness(root, manifest);
}
