// What a typed test may declare it needs from a real server, and how that need is answered: the
// `TEST_*_URL` variable `docker/test-services.env` writes for each service. Set, the test runs;
// unset, it is skipped with the service and the command that starts it in its own reported name.

/** The services a test may declare, each under the variable the test services publish it as. */
export const TEST_SERVICE_ENV = {
  postgres: 'TEST_DATABASE_URL',
  redis: 'TEST_REDIS_URL',
  nats: 'TEST_NATS_URL',
  smtp: 'TEST_SMTP_URL',
} as const;

export type TestService = keyof typeof TEST_SERVICE_ENV;

/**
 * The services the test stack `x new` writes starts (`scaffold-test-services.ts` in cli, held to
 * this list by `test-types-services.test.ts`). For these the start command makes a skipped test run.
 */
export const SCAFFOLD_STARTED_SERVICES = [
  'postgres',
  'redis',
  'nats',
] as const satisfies readonly TestService[];

/**
 * Every other service, with the server an app adds to its own test compose — a compile error until
 * a new `TEST_SERVICE_ENV` row is either started by the scaffold or named here.
 */
const SERVER_TO_ADD: Readonly<
  Record<
    Exclude<TestService, (typeof SCAFFOLD_STARTED_SERVICES)[number]>,
    { readonly server: string; readonly example: string }
  >
> = {
  smtp: { server: 'SMTP server', example: 'mailpit' },
};

const startedByScaffold = (service: TestService): boolean =>
  (SCAFFOLD_STARTED_SERVICES as readonly TestService[]).includes(service);

/**
 * The lines that start every service and point this shell at them — the same two the generated
 * `docker/docker-compose.test.yml` header names, so a skipped test's reason is a paste, not a hunt.
 */
export const TEST_SERVICES_START =
  'docker compose -f docker/docker-compose.test.yml up -d --wait && set -a && . docker/test-services.env && set +a';

type Env = Readonly<Record<string, string | undefined>>;

/** The declared services whose variable is unset or blank in `env`, in declared order. */
export const missingServices = (needs: readonly TestService[], env: Env): readonly TestService[] =>
  needs.filter((service) => (env[TEST_SERVICE_ENV[service]]?.trim() ?? '') === '');

/**
 * The suffix a skipped test's name carries: each missing service and the variable it is read from,
 * then the command that starts it — or, for a service the scaffold starts no server for, to start the
 * one the stack defines and, where it defines none, to add one: that command alone would skip
 * again. `undefined` when nothing is missing.
 */
export function serviceSkipReason(needs: readonly TestService[], env: Env): string | undefined {
  const missing = missingServices(needs, env);
  if (missing.length === 0) return undefined;
  const started = missing.filter(startedByScaffold);
  const reasons: string[] = [];
  if (started.length > 0) {
    const named = started.map((service) => `${service} (${TEST_SERVICE_ENV[service]})`).join(', ');
    reasons.push(`needs ${named} unset: ${TEST_SERVICES_START}`);
  }
  for (const service of missing) {
    if (startedByScaffold(service)) continue;
    const variable = TEST_SERVICE_ENV[service];
    // `missing` minus the started set is exactly the record's keys; the cast states that.
    const { server, example } = SERVER_TO_ADD[service as keyof typeof SERVER_TO_ADD];
    // Start first: a stack that already defines the server (this repo's) needs no edit.
    reasons.push(
      `needs ${service} (${variable}) unset: start the ${server} docker/docker-compose.test.yml ` +
        `defines and set ${variable} in docker/test-services.env — the stack \`x new\` writes ` +
        `defines none: add one (${example}, for instance) first`,
    );
  }
  return reasons.join('; ');
}
