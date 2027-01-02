// The one ordered list of codemods `x upgrade` runs, in run order (`since`, then `id`). A codemod
// module not listed here is refused by `index.test.ts`; `scripts/template-codemods.ts` refuses a
// scaffold-owned template change with no codemod for the next release, and a codemod repaired under
// a `since` already released, unless a row there says why.

import { codemod as advisoryOverrides } from './advisory-overrides';
import { codemod as agentKit } from './agent-kit';
import { codemod as agentWorktreesGitignore } from './agent-worktrees-gitignore';
import { codemod as agentsDevMcp } from './agents-dev-mcp';
import { codemod as agentsMdBudget } from './agents-md-budget';
import { codemod as agentsMdBudgetPromoted } from './agents-md-budget-promoted';
import { codemod as allBounded } from './all-bounded';
import { codemod as authenticatorSessionRefusal } from './authenticator-session-refusal';
import { codemod as biomeNoDefaultExport } from './biome-no-default-export';
import { codemod as bunfigIslandCoverage } from './bunfig-island-coverage';
import { codemod as chartDashboard } from './chart-dashboard';
import { codemod as ciAlarmRepo } from './ci-alarm-repo';
import { codemod as ciArtifactRetention } from './ci-artifact-retention';
import { codemod as ciDeadPlan } from './ci-dead-plan';
import { codemod as ciE2eBrowser } from './ci-e2e-browser';
import { codemod as ciFrozenInstall } from './ci-frozen-install';
import { codemod as ciPinnedActions } from './ci-pinned-actions';
import { codemod as ciServicesEnv } from './ci-services-env';
import { codemod as ciWeeklySchedule } from './ci-weekly-schedule';
import type { Codemod } from './codemod';
import { codemod as composeDevName } from './compose-dev-name';
import { codemod as defineErrorLeaf } from './define-error-leaf';
import { codemod as dependabotGroup } from './dependabot-group';
import { codemod as devSessionSecret } from './dev-session-secret';
import { codemod as devViewerCause } from './dev-viewer-cause';
import { codemod as dockerCommand } from './docker-command';
import { codemod as dockerPatches } from './docker-patches';
import { codemod as dockerignoreTests } from './dockerignore-tests';
import { codemod as docsCiParts } from './docs-ci-parts';
import { codemod as docsEnvGuard } from './docs-env-guard';
import { codemod as docsGateProse } from './docs-gate-prose';
import { codemod as docsIslandRows } from './docs-island-rows';
import { codemod as docsManyAgents } from './docs-many-agents';
import { codemod as docsShippedGuards } from './docs-shipped-guards';
import { codemod as docsShippedGuardsPromoted } from './docs-shipped-guards-promoted';
import { codemod as docsTestServices } from './docs-test-services';
import { codemod as docsVisualQuality } from './docs-visual-quality';
import { codemod as docsWorkerCommands } from './docs-worker-commands';
import { codemod as e2eSuiteFloor } from './e2e-suite-floor';
import { codemod as filteredWriteChain } from './filtered-write-chain';
import { codemod as formatEditedHook } from './format-edited-hook';
import { codemod as guardForkConverge } from './guard-fork-converge';
import { codemod as helmAlertsDeploy } from './helm-alerts-deploy';
import { codemod as helmAlertsDescriptions } from './helm-alerts-descriptions';
import { codemod as helmAlertsObjective } from './helm-alerts-objective';
import { codemod as helmLivenessGrace } from './helm-liveness-grace';
import { codemod as islandBudgets } from './island-budgets';
import { codemod as mergeDrivers } from './merge-drivers';
import { codemod as metricsProbeHealthz } from './metrics-probe-healthz';
import { codemod as migrateJobOrdered } from './migrate-job-ordered';
import { codemod as motionGuardsError } from './motion-guards-error';
import { codemod as offlineBudget } from './offline-budget';
import { codemod as onMount } from './on-mount';
import { codemod as repoUnboundedError } from './repo-unbounded-error';
import { codemod as reproGitignore } from './repro-gitignore';
import { codemod as runtimePin } from './runtime-pin';
import { codemod as settingsKitAllow } from './settings-kit-allow';
import { codemod as solid2AttributeCase } from './solid-2-attribute-case';
import { codemod as solid2Budgets } from './solid-2-budgets';
import { codemod as solid2EffectSplit } from './solid-2-effect-split';
import { codemod as solid2Imports } from './solid-2-imports';
import { codemod as solid2OfflineE2e } from './solid-2-offline-e2e';
import { codemod as solid2Pins } from './solid-2-pins';
import { codemod as solid2RuntimeOwner } from './solid-2-runtime-owner';
import { codemod as solidFloor } from './solid-floor';
import { codemod as testPorts } from './test-ports';
import { codemod as testServices } from './test-services';
import { codemod as testSuites } from './test-suites';
import { codemod as testingKitsOutOfApp } from './testing-kits-out-of-app';
import { codemod as themeToggleMountOver } from './theme-toggle-mount-over';
import { codemod as vendoredGuards } from './vendored-guards';
import { codemod as verifyFloorRoadmap } from './verify-floor-roadmap';
import { codemod as verifyFloorSkips } from './verify-floor-skips';
import { codemod as verifyFloorSteps } from './verify-floor-steps';

export const CODEMODS: readonly Codemod[] = [
  defineErrorLeaf,
  biomeNoDefaultExport,
  docsIslandRows,
  themeToggleMountOver,
  docsCiParts,
  chartDashboard,
  helmAlertsObjective,
  authenticatorSessionRefusal,
  agentsDevMcp,
  docsGateProse,
  metricsProbeHealthz,
  bunfigIslandCoverage,
  ciE2eBrowser,
  docsTestServices,
  testPorts,
  testSuites,
  verifyFloorSkips,
  docsShippedGuards,
  formatEditedHook,
  reproGitignore,
  solidFloor,
  vendoredGuards,
  verifyFloorSteps,
  helmAlertsDeploy,
  migrateJobOrdered,
  ciServicesEnv,
  docsEnvGuard,
  testServices,
  ciPinnedActions,
  ciArtifactRetention,
  ciWeeklySchedule,
  e2eSuiteFloor,
  docsManyAgents,
  docsWorkerCommands,
  mergeDrivers,
  agentKit,
  agentsMdBudget,
  docsVisualQuality,
  settingsKitAllow,
  agentWorktreesGitignore,
  helmAlertsDescriptions,
  allBounded,
  filteredWriteChain,
  motionGuardsError,
  onMount,
  repoUnboundedError,
  solid2AttributeCase,
  solid2Budgets,
  solid2EffectSplit,
  solid2Imports,
  solid2OfflineE2e,
  solid2Pins,
  solid2RuntimeOwner,
  testingKitsOutOfApp,
  composeDevName,
  agentsMdBudgetPromoted,
  docsShippedGuardsPromoted,
  guardForkConverge,
  verifyFloorRoadmap,
  dependabotGroup,
  runtimePin,
  ciAlarmRepo,
  islandBudgets,
  advisoryOverrides,
  ciDeadPlan,
  ciFrozenInstall,
  devSessionSecret,
  dockerignoreTests,
  offlineBudget,
  devViewerCause,
  dockerPatches,
  dockerCommand,
  helmLivenessGrace,
];
