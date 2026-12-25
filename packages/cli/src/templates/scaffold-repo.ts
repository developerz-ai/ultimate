// The REPO ROOT half of what `x new` writes: `app.config.ts`, the tooling configs, the committed
// env files — and the one list that names every other scaffold module in write order.
//
// Committed defaults only, so a fresh clone boots with `x dev` and no env scavenger hunt. Each
// workspace package owns its own files (`scaffold-<name>-package.ts`); docs and shims are
// scaffold-docs.ts, container files scaffold-container.ts.

import { ENV_EXAMPLE_PATH } from '@ultimat3/core';
import { REQUIRED_BUN } from '../app-root';
import { ADVISORY_OVERRIDES } from '../doctor-advisory-floors';
import { VERIFY_FLOOR_FILE } from '../verify-floor';
import type { GeneratedFile, NameSet } from './naming';
import { titleCase } from './naming';
import { BIN_SCRIPTS, binScript } from './scaffold-bin';
import { dbPackageFiles } from './scaffold-db-package';
import { docsFiles } from './scaffold-docs';
import { domainPackageFiles } from './scaffold-domain-package';
import { envExampleSource, envSchemaSource } from './scaffold-env';
import { PWA_COLORS } from './scaffold-errors';
import { rootGitattributesFile } from './scaffold-gitattributes';
import { scaffoldGuardFiles } from './scaffold-guards';
import { i18nFiles } from './scaffold-i18n';
import { mcpPackageFiles } from './scaffold-mcp-package';
import { uiPackageFiles } from './scaffold-ui-package';
import { verifyFloor } from './scaffold-verify-floor';

/**
 * Spelled once and pinned EXACTLY, because two places named it and a caret let them disagree:
 * `"^2.4.15"` beside a `$schema` of `2.4.15` installed 2.5.8, whose own parser then reported the
 * config as out of date on every `bun run lint`. A formatter is a build input: a floating range
 * is a `lint` step whose verdict depends on the day the app was installed.
 */
const BIOME_VERSION = '2.6.10';

/**
 * Pinned EXACTLY, to the version the framework is gated on (`scaffold-repo.test.ts` holds it to the
 * root `package.json`): `@ultimat3/*` ships its TypeScript source, so an app typechecks framework
 * code against ITS Bun types. A caret let `@types/bun` 1.5.0 (2026-12-19, `exitCode: number | null`)
 * reach every `x new` the hour it was published, and the scaffold's first `bun run verify` was red.
 */
export const BUN_TYPES_VERSION = '1.5.0';

/**
 * The checker a scaffolded app typechecks with, and it must not lag the one the FRAMEWORK is built
 * and gated on: `@ultimat3/*` ships `.d.ts` emitted by this compiler, so an app pinned a major
 * behind reads the types its own dependencies were written against through an older checker.
 * It drifted for exactly the reason `BIOME_VERSION` did not — Biome's was spelled once as a
 * constant and TypeScript's was a literal buried in a dependency block, so the framework moved to
 * 7.x and every `x new` kept scaffolding `^6.0.3`. `scaffold-repo.test.ts` now pins this against
 * the repo's own root `package.json`, so the next bump cannot leave the scaffold behind in silence.
 * Exported for `typescript-floor.ts`: `x upgrade` and `x doctor` hold an EXISTING app to it.
 */
export const TYPESCRIPT_VERSION = '^7.0.2';

/**
 * The Solid runtime every island and `@ultimat3/ui` component renders with — `solid-js` and its DOM
 * renderer `@solidjs/web`, released in lockstep and pinned to one version — exact for the reason
 * `BIOME_VERSION` is: the CLI compiles islands with the `@solidjs/babel-plugin` its manifest
 * names, and a scaffold that installed an older runtime than the compiler targets drifted as a
 * buried literal (1.9.14 beside the repository's 1.9.15). `scaffold-repo.test.ts` holds it equal to the root manifest's.
 */
export const SOLID_VERSION = '2.0.5';

// `engines.bun` is `REQUIRED_BUN`, the floor the SHIPPED `x` enforces
// (`packages/cli/src/app-root.ts`), and not a second literal. It was one: `>=1.3.0`, a whole minor
// BELOW the CLI the app then runs, so on a box with Bun 1.3.x `bun install` succeeded and the very
// next line of `bun run setup` died `X_BUN_VERSION: Bun 1.3.14 is older than the required 1.4.0` — a
// floor admitting a runtime the app's own first command refuses. Interpolated, the two cannot
// disagree; `scripts/bun-pin.test.ts` reads the emitted string as one more pin site, and
// `github/ci.yml.ts` pins the workflow's Bun to the same constant.
// `version` is not decoration: the manifest's app version IS the contract's compatibility gate, and
// the manifest never fabricates one, so an app scaffolded without it failed `x manifest` and every
// production boot with X_APP_PACKAGE_INVALID. Every `@ultimat3/*` is pinned EXACT — what `x upgrade`
// writes and `x doctor` holds an app to (`X_FRAMEWORK_PIN_RANGE`): a caret let `bun update` move the
// framework without the hop's codemods. `doctor-pins.test.ts` holds every shape to it.
// `overrides` holds the advisory floors no range the framework depends on admits, from the table
// `x doctor` reads: without it a fresh app's first `bun audit` names an advisory it cannot update past.
const rootPackage = (app: NameSet, version: string): string => `{
  "name": "${app.kebab}",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "workspaces": [
    "apps/*",
    "packages/*"
  ],
  "scripts": {
    "setup": "${binScript(BIN_SCRIPTS.setup)}",
    "predev": "${binScript(BIN_SCRIPTS.setup)} --check",
    "dev": "x dev",
    "preverify": "${binScript(BIN_SCRIPTS.setup)} --check",
    "verify": "x verify",
    "typecheck": "tsc -p . --pretty",
    "lint": "biome check .",
    "test": "bun test --isolate",
    "db:migrate": "x db migrate",
    "db:seed": "x db seed"
  },
  "devDependencies": {
    "@biomejs/biome": "${BIOME_VERSION}",
    "@electric-sql/pglite": "^0.5.4",
    "@types/bun": "${BUN_TYPES_VERSION}",
    "@ultimat3/testing": "${version}",
    "typescript": "${TYPESCRIPT_VERSION}"
  },
  "dependencies": {
    "@solidjs/web": "${SOLID_VERSION}",
    "@ultimat3/action": "${version}",
    "@ultimat3/admin": "${version}",
    "@ultimat3/auth": "${version}",
    "@ultimat3/cache": "${version}",
    "@ultimat3/cli": "${version}",
    "@ultimat3/core": "${version}",
    "@ultimat3/db": "${version}",
    "@ultimat3/entity": "${version}",
    "@ultimat3/http": "${version}",
    "@ultimat3/i18n": "${version}",
    "@ultimat3/jobs": "${version}",
    "@ultimat3/mail": "${version}",
    "@ultimat3/mcp": "${version}",
    "@ultimat3/money": "${version}",
    "@ultimat3/policy": "${version}",
    "@ultimat3/pwa": "${version}",
    "@ultimat3/query": "${version}",
    "@ultimat3/realtime": "${version}",
    "@ultimat3/render": "${version}",
    "@ultimat3/schema": "${version}",
    "@ultimat3/seo": "${version}",
    "@ultimat3/storage": "${version}",
    "@ultimat3/ui": "${version}",
    "solid-js": "${SOLID_VERSION}"
  },
  "overrides": ${JSON.stringify(ADVISORY_OVERRIDES, null, 2).replaceAll('\n', '\n  ')},
  "engines": {
    "bun": ">=${REQUIRED_BUN}"
  }
}
`;

/**
 * `"incremental": true` is ONE line and it is the difference between a 4.9s typecheck and a 92s
 * one. Measured on a 166-file scaffold with no source change between runs: 92s wall / 43s user CPU
 * without it, 4.9s / 8.8s warm with it.
 *
 * The typecheck is `tsc -p .`, never `-b`, `As of 2026-09-23` (#450) — here, in the scaffold's
 * `typecheck` script, and in `x verify`'s step (`verify-typecheck.ts`, for any root without
 * `references`). `-b` decides "up to date?" by MTIME, and Bun installs a dependency as hardlinks
 * carrying its cache's old mtimes: upgrading to a version already in the cache left every input
 * older than the buildinfo, so `-b` skipped the program and reported green while a cold CI was
 * red. `-p` with `incremental` compares content hashes, and `-b` also wanted an emitted
 * `app.config.js` that `noEmit` never writes — which is why this line was first needed.
 *
 * The note lives HERE and not in the emitted file, for the reason `biome.json` below gives: an app
 * author has no use for eight lines of framework archaeology in their own tsconfig, and
 * `*.tsbuildinfo` is already in the scaffold's `.gitignore`.
 *
 * ONE alias for every workspace: `@<app>/<pkg>` tries `packages/<pkg>/src` first, then
 * `@<app>/<app-ws>/<module>` falls through to `apps/<app-ws>/<module>` — TypeScript tries each
 * substitution in order. A per-app line (`@<app>/web/*`) meant `x g app <name>` had to edit this
 * file, and an app added by hand without one failed `typecheck` on its first import.
 */
const rootTsconfig = (app: NameSet): string => `{
  "compilerOptions": {
    "target": "ES2023",
    "module": "ESNext",
    "moduleResolution": "bundler",
    "lib": ["ES2023", "DOM", "DOM.Iterable"],
    "types": ["bun"],
    "paths": {
      "@${app.kebab}/*": ["./packages/*/src", "./apps/*"]
    },
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": true,
    "verbatimModuleSyntax": true,
    "isolatedModules": true,
    "skipLibCheck": true,
    "noEmit": true,
    "incremental": true,
    "resolveJsonModule": true,
    "jsx": "preserve",
    "jsxImportSource": "@solidjs/web"
  },
  "exclude": ["node_modules", "dist", ".x"]
}
`;

/**
 * The env half of `app.config.ts`, projected from `SCAFFOLD_ENV_SCHEMA` — never typed out here.
 * `envSchema` is a named export on purpose and not an inline argument: `defineEnv()` returns the
 * resolved VALUES, so an inline record is unreachable afterwards, and `.env.example`, `x env
 * check` and the gate's drift check are all projections of the record rather than of the values.
 */
const envDeclaration = (): string => `${envSchemaSource()}

/**
 * Validated once, at module scope, before anything listens: a missing or malformed key fails the
 * boot in ~40ms naming every offender at once, never as a 500 an hour later.
 */
export const env = defineEnv(envSchema);`;

/**
 * No `installPrompt`, no `afterSignInPath`, no `modelEnv`, and no `realtime.tier`. All four were
 * declared by `defineConfig`, defaulted by it, and read by NO file; all four are DELETED from
 * `packages/core/src/config.ts` — the first three as of 2026-08-22, `tier` on 2026-08-23 — whose
 * header now records the removals rather than the marker this comment used to cite. So scaffolding
 * one is no longer a switch with no wire: it is `TS2353` in the generated app's first `x verify`,
 * which is CI's `scaffold-smoke` job. The note belongs HERE rather than in the emitted file: an app
 * author has no use for a comment about keys their config does not name.
 *
 * `tier` is the one that got through, and it says what the list was worth. It accepted
 * `'channels' | 'live-queries' | 'local-first'`, and nothing read the value — silent, and shaped
 * like a capability. Which realtime tier an app is on is decided by what it DECLARES: a `channel()`
 * topic, a `live: true` query, a local store. `scaffold-config.test.ts` no longer holds a list of
 * dead names to remember; it resolves every key path this literal writes against what `defineConfig`
 * really returns, so the fourteenth deletion fails there with no edit here.
 */
const appConfig = (
  app: NameSet,
): string => `// The one config file. Everything the app needs to boot is here, typed and validated at startup —
// a missing value fails the boot with the exact command that fixes it, never at the first request.
// A named export, never a default: the CLI and the runtime both import \`config\` by name.
import type { EnvSchema } from '@ultimat3/core';
import { defineConfig, defineEnv, defineMeasurementActor, userActor } from '@ultimat3/core';

${envDeclaration()}

export const config = defineConfig({
  name: '${app.kebab}',
  // Locales are declared by the catalogs (\`defineCatalogs\` in \`packages/i18n/src/index.ts\`); no
  // zone or currency default exists — every format call names its zone, every \`Money\` its currency.
  // Env KEYS, never the value: the same image deploys to every environment. The database is
  // configured from the environment — \`DATABASE_URL\` and \`DATABASE_POOL_MAX\`. Off by default,
  // \`database: { rowSecurity: true }\` adds the database's own tenant guard under the repository's.
  // The tiers ARE the cache selection: add 'redis' to build the shared rung, which reads
  // \`REDIS_URL\` and refuses the boot when it is unset.
  cache: { tiers: ['request-memo', 'lru'] },
  jobs: { queues: ['default'], concurrency: 4 },
  // The bus is NATS_URL's: unset, one node's in-process fanout; set it to scale past one node.
  realtime: { enabled: true },
  // \`name\` and \`colors\` are what an install prompt shows and what a browser paints the splash
  // with before any stylesheet has loaded — the four values the framework cannot derive, so
  // \`defineConfig\` refuses \`pwa.enabled: true\` without them. Raw hex is legal here and nowhere
  // else in an app.
  pwa: {
    enabled: true,
    // The document an offline navigation gets when the cache has no answer, and the path
    // \`apps/web/site/offline/page.tsx\` serves. Required once \`enabled\` is true: an installable
    // app that shows the browser error page offline is the failure the block exists to prevent.
    offline: { fallback: '/offline' },
    name: '${titleCase(app.raw)}',
    colors: {
      light: { themeColor: '${PWA_COLORS.themeColor}', backgroundColor: '${PWA_COLORS.lightBackground}' },
      dark: { themeColor: '${PWA_COLORS.themeColor}', backgroundColor: '${PWA_COLORS.darkBackground}' },
    },
  },
  // The theme a first visit opens in; the framework inlines the no-flash boot script that reads
  // it, and a choice stored by the theme toggle wins over it on every later visit; 'system' follows
  // the OS.
  theme: { defaultMode: 'dark' },
  ai: { mcp: { expose: true } },
});

/**
 * Who \`x build\`'s budget pass renders \`app/\` as. A page that reads rows reads its actor's org
 * through the typed handle, which refuses an actor with none (X_TENANCY_ACTOR_ORG_REQUIRED) — and
 * the framework's default measurement actor is a \`service\` with no org, so such a route is never
 * weighed (X_BUDGET_UNMEASURED). A member of the demo org is a declared viewer: no row has to
 * exist. Loaded lazily, so this file's import graph stays the config's own.
 */
defineMeasurementActor(async () => {
  const { DEMO_ORG_ID } = await import('./apps/web/shared/demo-org');
  return userActor({ id: 'x-build-measure', orgId: DEMO_ORG_ID, roles: ['member'] });
});
`;

// `biome.json` is strict JSON — Biome's own parser rejects a `//` comment in it, which made every
// scaffolded app fail its first `x verify` on the config rather than on the code. The note lives
// here, where whoever would change the line reads it: x.manifest.json and openapi.json are
// emitted byte-for-byte by `x manifest`, so a formatter rewriting them puts `x manifest` and
// `x verify` in a loop neither can win; `**/migrations` is the same rule and the same glob this
// repo's own biome.json carries, because `x db gen` writes the `.sql` and its sidecar. `preset`,
// not `recommended`: the older key is deprecated from 2.5 on and printed a migration notice.
// `!**/.x` makes the app's fix chain terminate: `x build` writes MINIFIED island bundles there, and
// without it `lint` reported ~175 `noCommaOperator`/`noAssignInExpressions` errors in Bun's own
// output whose `fix:` still exits 1, so `x verify` was red forever once `x build` ran. `--unsafe` was
// worse — it REWROTE a content-hashed chunk in place, so the name no longer matched the bytes.
// `vcs.useIgnoreFile` excludes every future generated directory the app adds to `.gitignore`, and
// needs that file to EXIST else Biome exits 1 — `x new` writes it. `markdown`/`yaml` formatters are
// OFF and `**/helm/templates` leaves the file list: 2.6 is the first Biome that reads either, and
// Go-templated manifests are a parse ERROR, not a format miss. `css.quoteStyle` is `single` and SCSS
// turns `noUnknownUnit` off: 2.6 begins PARSING SCSS too, its default is double, and a token call
// reads as a dimension (`tokens.text('lg')` → unit `lg`), so both misfire on the framework's own
// idiom. `noDefaultExport`: a default-exported action registered under the name "default" — the
// export is the name the API, the manifest and the MCP tool carry. `types/scss.d.ts`'s ambient class
// map is the one default export, and the override names that file alone. `noFloatingPromises` (still
// "nursery" in 2.6) is the rule this repo holds itself to: a promise nobody awaits. It follows types
// declared in the app only, so a package's call (`job.enqueue()`) is the `unawaited-enqueue` guard's.
const biome = (): string => `{
  "$schema": "https://biomejs.dev/schemas/${BIOME_VERSION}/schema.json",
  "vcs": { "enabled": true, "clientKind": "git", "useIgnoreFile": true },
  "files": {
    "includes": [
      "**",
      "!**/.x",
      "!**/dist",
      "!**/.output",
      "!**/migrations",
      "!**/helm/templates",
      "!x.manifest.json",
      "!openapi.json"
    ]
  },
  "formatter": { "indentStyle": "space", "indentWidth": 2, "lineWidth": 100 },
  "css": { "formatter": { "quoteStyle": "single" } },
  "linter": {
    "rules": {
      "preset": "recommended",
      "nursery": { "noFloatingPromises": "error" },
      "suspicious": { "noExplicitAny": "error" },
      "correctness": { "noUnusedVariables": "error", "noUnusedImports": "error" },
      "style": { "useNodejsImportProtocol": "error", "noDefaultExport": "error" }
    }
  },
  "javascript": {
    "formatter": { "quoteStyle": "single", "semicolons": "always", "trailingCommas": "all" }
  },
  "markdown": { "formatter": { "enabled": false } },
  "yaml": { "formatter": { "enabled": false } },
  "overrides": [
    {
      "includes": ["**/scss.d.ts"],
      "linter": { "rules": { "style": { "noDefaultExport": "off" } } }
    },
    {
      "includes": ["**/*.scss"],
      "linter": { "rules": { "correctness": { "noUnknownUnit": "off" } } }
    }
  ]
}
`;

const bunfig = (): string => `[test]
root = "."
# Frozen clock, seeded RNG, sealed network — nondeterminism in a test is a bug.
preload = ["@ultimat3/testing/preload"]
`;

const scssTypes =
  (): string => `// SCSS modules resolve to a class-name map at build time. Ambient because an import cannot
// reach a declaration file — every surface names this file in its tsconfig "include".

declare module '*.module.scss' {
  const classes: Readonly<Record<string, string>>;
  export default classes;
}

// A plain stylesheet is the global layer: it emits top-level CSS and has no class map worth
// binding, so \`shared/global.ts\` imports it for the side effect alone. Without this declaration
// \`tsc\` reports TS2307 on the one import that puts the app's tokens in the document.
declare module '*.scss' {
  const classes: Readonly<Record<string, string>>;
  export default classes;
}
`;

// Build output is ROOT-ANCHORED, and that is not cosmetic: an unanchored `dist/` or `coverage/`
// matches a directory of that name at ANY depth, so `apps/web/site/dist/page.tsx` — an app's own
// `/dist` route, the directory IS the URL — was a file git refused to commit and `x dev` refused to
// reload. `packages/*/dist/` keeps a workspace's build output ignored without reaching a surface.
// `/.claude/worktrees/`: an agent's git worktree is a whole second checkout, which `lint` (Biome
// reads this file) and `x dev`'s watcher would otherwise take for the app's own source.
const gitignore = (): string => `node_modules/
.x/
/dist/
packages/*/dist/
*.tsbuildinfo
.env
.env.*.local
.env.production
/coverage/
playwright-report/
test-results/
repro/bundle-*.json
/.claude/worktrees/
`;

// Values, not declarations — the declaration is `envSchema` and `.env.example` is its projection.
// Every key here is one `envSchema` declares, plus `ROLE`, which `@ultimat3/core` reads directly
// (`roles.ts`) and no app schema may redeclare.
const envDevelopment =
  (): string => `# Committed non-secret defaults. Per-box secrets go in .env.development.local, which wins.
# Empty DATABASE_URL means "embedded": x dev runs PGlite in-process, no Docker required.
DATABASE_URL=
NATS_URL=
PORT=3000
SESSION_SECRET=dev-only-not-a-real-secret-never-deploy-it
ROLE=web
`;

/**
 * `example` reaches only the four files that describe the slice's table — schema, seed, initial
 * migration, and nothing in the catalog. Everything else is the same app either way, which is what
 * `--no-example` promises: the same shape with an empty `app/`.
 */
export function repoFiles(
  app: NameSet,
  version: string,
  example: boolean,
  /** The app's directory, when known: the test stack's name and ports (`scaffold-test-services`). */
  root?: string,
): readonly GeneratedFile[] {
  return [
    ...docsFiles(app, root),
    { path: 'package.json', contents: rootPackage(app, version) },
    { path: 'tsconfig.json', contents: rootTsconfig(app) },
    { path: 'biome.json', contents: biome() },
    { path: 'bunfig.toml', contents: bunfig() },
    { path: 'app.config.ts', contents: appConfig(app) },
    { path: VERIFY_FLOOR_FILE, contents: verifyFloor({ jobs: example, pages: true }) },
    { path: 'types/scss.d.ts', contents: scssTypes() },
    { path: '.gitignore', contents: gitignore() },
    // Every text file LF whatever `core.autocrlf` says — a Windows checkout is otherwise CRLF.
    rootGitattributesFile(),
    { path: '.env.development', contents: envDevelopment() },
    // Committed, and generated: `x env example` rewrites this file from `envSchema`, and the
    // gate's `manifest` step fails with X_ENV_EXAMPLE_DRIFT when the two stop agreeing. A
    // scaffold that shipped a hand-written one would fail its own first `x verify`.
    { path: ENV_EXAMPLE_PATH, contents: envExampleSource() },
    // One call per workspace package, in write order. Each owns its own files (`scaffold-i18n.ts`
    // already did), so this list stays a table of contents rather than a second copy of every
    // package's contents.
    // The app's own conventions, as build errors. Not a package — `guards/` sits at the repo root
    // because the gate discovers it there, and every rule it holds is about the whole app.
    ...scaffoldGuardFiles(),
    ...domainPackageFiles(app),
    ...dbPackageFiles(app, example),
    ...i18nFiles(app, version),
    ...uiPackageFiles(app),
    ...mcpPackageFiles(app),
  ];
}
