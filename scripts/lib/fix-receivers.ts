// The objects a framework `fix:` line calls a method on, and the interface each one is: what
// `scripts/fix-calls.ts` holds those calls to. Spelled as the lines spell them, and scoped to the
// packages that use the name for that object — `page` is a scrape page in one package and a
// browser tab in another. A receiver missing here is a call nobody checks: add its row.

/** [as written, the repo paths this meaning holds under, the declaring file, the interface]. */
export type FixReceiver = readonly [
  receiver: string,
  under: string,
  file: string,
  interfaceName: string,
];

/** Any table of the handle, `db.posts` or `db.<entity>`. */
export const ANY_TABLE = 'db.*';
/** An interpolated name with nothing in front of it, as `staticFix` renders one. */
export const INTERPOLATED = '<value>';

export const FIX_RECEIVERS: readonly FixReceiver[] = [
  [ANY_TABLE, 'packages/', 'packages/entity/src/query.ts', 'Table'],
  // `posts.where(…)` names the ENTITY, which declares and answers no row: a read is `db.posts`'s.
  [INTERPOLATED, 'packages/entity/', 'packages/entity/src/entity.ts', 'EntityCore'],
  ['answer', 'packages/core/', 'packages/core/src/outbound-types.ts', 'OutboundAnswer'],
  ['artifact', 'packages/scraping/', 'packages/scraping/src/artifacts.ts', 'ArtifactWriter'],
  ['auth.adapter', 'packages/', 'packages/auth/src/adapter.ts', 'AuthAdapter'],
  ['auth.limiter', 'packages/', 'packages/auth/src/rate-limit.ts', 'AuthLimiter'],
  ['auth.orgLimiter', 'packages/', 'packages/auth/src/rate-limit.ts', 'AuthLimiter'],
  ['cache', 'packages/cache/', 'packages/cache/src/tiers.ts', 'CacheStack'],
  ['client', 'packages/db/', 'packages/db/src/listen.ts', 'ListeningClient'],
  ['ctx', 'packages/', 'packages/core/src/context.ts', 'Ctx'],
  ['deviceLink', 'packages/', 'packages/realtime/src/device-socket.ts', 'DeviceSocket'],
  ['disk', 'packages/', 'packages/storage/src/driver.ts', 'StorageDriver'],
  ['driver', 'packages/jobs/', 'packages/jobs/src/driver.ts', 'JobDriver'],
  ['fence', 'packages/core/', 'packages/core/src/generation-fence.ts', 'GenerationFence'],
  ['handle', 'packages/', 'packages/jobs/src/job-types.ts', 'JobHandle'],
  ['http', 'packages/scraping/', 'packages/scraping/src/http.ts', 'ScrapeHttp'],
  ['network', 'packages/testing/', 'packages/testing/src/fixture-network.ts', 'TestNetwork'],
  ['page', 'packages/scraping/', 'packages/scraping/src/page.ts', 'ScrapePage'],
  ['page', 'packages/testing/', 'packages/testing/src/test-types.ts', 'PageLike'],
  ['passkeys', 'packages/auth/', 'packages/auth/src/passkey-login.ts', 'PasskeyLogin'],
  ['passwordReset', 'packages/auth/', 'packages/auth/src/verify.ts', 'VerificationPurposeHandle'],
  ['repo', 'packages/entity/', 'packages/entity/src/repo.ts', 'Repo'],
  ['server', 'packages/auth/', 'packages/auth/src/authorization-server.ts', 'AuthorizationServer'],
  ['session', 'packages/testing/', 'packages/testing/src/cdp-e2e-session.ts', 'E2eSession'],
  ['step', 'packages/', 'packages/jobs/src/steps-api.ts', 'StepApi'],
  ['stepUp', 'packages/auth/', 'packages/auth/src/passkey-step-up.ts', 'PasskeyStepUp'],
  ['store', 'packages/pwa/', 'packages/pwa/src/push-store.ts', 'PushSubscriptionStore'],
  ['t', 'packages/', 'packages/schema/src/validators.ts', 'TNamespace'],
  ['tab', 'packages/testing/', 'packages/testing/src/cdp-e2e-page.ts', 'E2eTab'],
  ['tree', 'packages/testing/', 'packages/testing/src/temp-tree.ts', 'TempTree'],
  ['vectorStore', 'packages/ai/', 'packages/ai/src/vector.ts', 'VectorStore'],
];
