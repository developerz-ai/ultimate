// Where a per-domain test kit kept in an app's boot scan belongs: one matcher, read by the
// `testing-kits-out-of-app` codemod that moves it and by the `X_BOUNDARY_DEV_IMPORT` hint that
// names the move, so the hint offers exactly what the codemod does. A leaf: the boot reads it.

/** `apps/<app>/app/<domain>/testing/<file>.ts(x)`: `s`, so a newline in a name is still a name. */
export const TESTING_KIT = /^(apps\/[^/]+\/)app\/([^/]+)\/testing\/(.+\.tsx?)$/s;

/** `apps/web/app/board/testing/x.ts` → `apps/web/testing/board/x.ts`; undefined for any other path. */
export function testingKitHome(path: string): string | undefined {
  const [, workspace, domain, rest] = TESTING_KIT.exec(path) ?? [];
  return workspace === undefined ? undefined : `${workspace}testing/${domain}/${rest}`;
}
