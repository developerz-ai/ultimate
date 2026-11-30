// Every environment variable the machine ledger reads or sets, and which runner counts as CI. A
// leaf: the worker planner and the error classes need these names without loading the ledger.

export type HeavyEnv = Readonly<Record<string, string | undefined>>;

/** The ledger's directory. Set by a test or an unusual machine; also opts a test run back in. */
export const HEAVY_DIR_ENV = 'ULTIMATE_HEAVY_DIR';
/** What the ledger admits in total (`8g`), replacing half of RAM. `0` turns it off. */
export const HEAVY_MEMORY_ENV = 'ULTIMATE_HEAVY_MEMORY';
/** The local core ceiling, replacing `LOCAL_CORE_CAP`. */
export const HEAVY_CORES_ENV = 'ULTIMATE_HEAVY_CORES';
/** `0` turns the CPU half of admission off (`heavy-pressure.ts`); memory still applies. */
export const HEAVY_CPU_ENV = 'ULTIMATE_HEAVY_CPU';
/** Set on a holder's children: the reservation file they run inside. A protocol, not a knob. */
export const HEAVY_HOLD_ENV = 'ULTIMATE_HEAVY_HOLD';

/**
 * The variables a hosted CI runner sets itself. A plain `CI=true` is not one: a dev shell or an
 * agent fleet's box may export it, and that box is shared (owner, 2026-11-30).
 */
export const CI_RUNNER_ENV = [
  'GITHUB_ACTIONS',
  'GITLAB_CI',
  'BUILDKITE',
  'CIRCLECI',
  'TRAVIS',
  'TF_BUILD',
  'JENKINS_URL',
  'BITBUCKET_BUILD_NUMBER',
  'CODEBUILD_BUILD_ID',
  'DRONE',
  'SEMAPHORE',
  'APPVEYOR',
  'TEAMCITY_VERSION',
] as const;

const truthy = (value: string | undefined): boolean =>
  value !== undefined && value !== '' && value !== '0' && value.toLowerCase() !== 'false';

/**
 * A CI runner is single-tenant: nothing to queue behind, every core and all its memory the run's.
 * Every resource decision reads this — the ledger, the core cap, the CPU gate, the worker plan.
 */
export const ciRunner = (env: HeavyEnv): boolean => CI_RUNNER_ENV.some((name) => truthy(env[name]));

/** `CI` as a tool reads it (`x env`): any truthy spelling. Never a resource decision: `ciRunner`. */
export const isCi = (env: HeavyEnv): boolean => {
  const value = env['CI'];
  return value !== undefined && value !== '' && value !== '0' && value !== 'false';
};
