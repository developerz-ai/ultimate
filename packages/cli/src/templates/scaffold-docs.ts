// The human-authored half of what `x new` writes: the READMEs, the agent-facing convention
// files, the bin/ scripts and the optional dev compose.
//
// Separated from the config half so neither file has to be scrolled to find the other — one file,
// one job applies to templates too. The image, its ignore file, the production topology and the
// deploy page are `scaffold-container.ts`; the `.claude/` harness that reads CLAUDE.md is
// `scaffold-claude.ts`; the one workflow is `github/ci.yml.ts`.

import { LINE_CEILING } from '../workspace-checks';
import { githubFiles } from './github/ci.yml';
import type { GeneratedFile, NameSet } from './naming';
import { NATS_IMAGE, POSTGRES_IMAGE, S3_GATEWAY_IMAGE } from './pinned-images';
import { binFiles } from './scaffold-bin';
import { claudeFiles } from './scaffold-claude';
import { containerFiles } from './scaffold-container';
import { designFiles } from './scaffold-design';
import { mcpJsonFile } from './scaffold-mcp-json';
import { testServicesFiles } from './scaffold-test-services';

/**
 * The `agentsMdMaxBytes` a scaffold's `x.verify.json` declares: the manifest default (12,000 B)
 * plus 1,120 B, measured — the motion-adapter, frame-loop and effects rows, the TS-scan guards on
 * the timing and motion rows, the Visual quality section and the kit line (plan 101, slice 09) took
 * the default scaffold from 11,723 B to 12,843 B and the largest shape (`saas`) from 11,998 B to
 * 13,118 B. A raise, not a cut: each added row names a guard or a check the gate runs. Then
 * +620 B (plan 101 sweep 1, slice 05): the five rows naming the six promoted guards (612 B) took the
 * default to 13,455 B and `saas` to 13,730 B. Then +160 B (33.1.0): the native-attributes row
 * naming `legacy-jsx-attribute` (154 B, gated in a new app, so not `reported`) took the default to
 * 13,595 B and `saas` to 13,870 B.
 * Then +97 B: the jobs row naming `unawaited-enqueue` took the default to 13,692 B and `saas` to
 * 13,967 B.
 * Then +198 B: the test-time row naming `frozen-clock-limit`, gated in a new app. For the name the
 * budget tests use (`dashboardapp`) the default went from 13,706 B to 13,904 B and `saas`, still the
 * largest, from 13,981 B to 14,179 B, so the cap went from 14,000.
 * Then +131 B: the secrets row naming `hardcoded-secret`, gated in a new app: 14,035 B and 14,310 B.
 */
export const SCAFFOLD_AGENTS_MD_MAX_BYTES = 14_400;

/**
 * The one convention file, under two names: `CLAUDE.md` holds it and `AGENTS.md` is a relative
 * symlink to it (the owner's ruling, 2026-11-03), so there is no second copy to drift. Every word
 * stays vendor-neutral, because every agent reads it — `scaffold-agents-md.test.ts` refuses one.
 */
const conventions = (app: NameSet): string => `# ${app.pascal}

One file, two names: \`AGENTS.md\` is a symlink to it.
Facts live in \`x.manifest.json\`; this file holds only what an agent cannot infer from the code.

Every row below names what refuses it. A rule with nothing in the last column does not exist.

There is no global \`x\`: every command here is \`bunx x …\`, the CLI this app installs.

Before stating or working around a framework limit, ask the installed framework:
\`bunx x docs "<question>"\`, and \`bunx x errors explain <CODE>\` for an error code.

Before an edit, ask what it reaches: \`bunx x impact <file> --json\` names the routes, actions,
queries, jobs, MCP tools, published operations and tests it touches, each with provenance.

| Rule | Detail | Refused by |
|---|---|---|
| One gate | \`bun run verify\` — \`bunx x verify\`, which builds what its \`budgets\` step weighs. Green means shippable; never merge red. CI runs the same gate, cut into parts: \`bun run verify plan --json\` names them, each runner runs \`bun run setup && bun run verify --only <steps>\`, and \`bun run verify merge\` is the verdict | the gate itself, and \`.github/workflows/ci.yml\` on every push and pull request; \`.github/workflows/image.yml\` publishes only a commit it passed |
| Coverage | the unit suite covers 95% of the lines and functions of this app's own source — every file under \`apps/\` and \`packages/\`, one no test loads counted at 0%. A floor, not the goal: a test added to raise it is proven by mutation — break the source, watch it go red, restore | \`X_COVERAGE_BELOW_FLOOR\` on the \`unit\` step; \`coverage\` in \`x.verify.json\` states the floor, and it only rises |
| Many agents | a worker: \`bun test ./<file>\`, \`bunx x test --filter <path>\`; the coordinator: the gate, once | review |
| One way | generators, not hand-rolled files: \`bunx x g resource\`, \`bunx x g action\`, \`bunx x g route\` | review |
| Surfaces | \`site/\` is 0kb JS and may not import \`app/\`; \`shared/\` is a leaf | \`X_BOUNDARY_SITE_TO_APP\` |
| Data | routes call actions and queries; only \`repo.ts\` touches the database | \`X_BOUNDARY_ROUTE_TO_DB\` |
| Repos | a \`repo.ts\` reads through the typed handle, never a \`sql\` literal it can express; reported, not refused: an \`await\` per loop turn outside \`expectedQueryLoop('<why>', fn)\`, a bare \`.all()\` (it stops at 50 rows: say \`.limit(n)\`) | \`repo-raw-sql\`, \`repo-await-in-loop\`, \`repo-unbounded\` |
| Fan-out | a database call per element of a list runs through \`mapBounded(rows, fn, { width })\` from \`@ultimat3/core\` — never \`Promise.all(rows.map(async …))\`, one statement per row at once; a \`// why:\` on the line admits a list bounded where it is built | \`unbounded-fanout\` |
| Jobs | a job's \`.enqueue()\` is awaited, so a refused one is never lost | \`unawaited-enqueue\` |
| Vendors | a server \`fetch(\` carries a \`signal\` in its own options — better, it is \`outbound()\` from \`@ultimat3/core/outbound\`: a deadline, the caller's signal, safe-only retry | \`raw-fetch\` |
| Runtime | every Bun pin — \`packageManager\`, \`.bun-version\`, CI's \`bun-version:\`, the image's \`FROM oven/bun:\` — names the version \`engines.bun\` declares, and an image builds on a digest | \`runtime-pin\` |
| Env | declared in \`envSchema\` | \`undeclared-env\` |
| Secrets | no credential in the code or its configuration: \`bunx x secrets set <NAME>\`, read from \`env\` | \`hardcoded-secret\` |
| Polling | an island re-reads a query on a timer with \`useQuery(ref, input, { poll: pollEvery(ms) })\` (\`@ultimat3/realtime\`), anything else with \`visibleInterval(run, ms)\` from \`@ultimat3/core/page\` — no call while the tab is hidden, none after a lost session — never a bare \`setInterval(\`; a \`// why:\` on the line admits a tick that is not a read | \`raw-interval\` |
| Confirmation | a destructive act asks through \`ConfirmDialog\` from \`@ultimat3/ui\` — Cancel focused, a native post, stays open on a refusal — never \`confirm(\`; a \`// why:\` on the line admits a call that is not that question | \`native-confirm\` |
| Errors | never \`throw new Error\` — declare each code once, \`defineError({ code, title, status, cause, fix })\` from \`@ultimat3/core/page\`, and throw its class; never a handwritten \`UltimateError\` subclass | \`bare-error\`, \`error-declared\` |
| Money | \`{ minor, currency }\`, never a float — \`money()\` on the column | the type: \`price: 19.99\` is TS2322, \`number\` is not \`MoneyInput\` |
| Time | store UTC, format with an explicit IANA time zone | \`unzoned-date\` |
| Test time | \`Date.now()\` is frozen in a test, so \`Date.now() - started\` does not measure the work: read \`performance.now()\`, or \`advanceClock(ms)\` and expect the exact value | \`frozen-clock-limit\` |
| Strings | every user-facing string goes through \`t()\` | \`untranslated-string\` |
| Colour | semantic tokens only, never a raw hex | \`raw-colour\` |
| Lengths | a length is a token or \`rem()\`, never a raw \`px\` | \`raw-length\` |
| Breakpoints | a viewport query names a breakpoint rung (\`respond-up\`, \`respond-down\`, \`respond-between\`), never a width | \`raw-breakpoint\` |
| Layers | a \`z-index\` is a named layer, never a number | \`raw-z-index\` |
| Shadows | a shadow comes off the shadow scale, never a hand-written offset and blur | \`raw-shadow\` |
| Timing | a duration and an easing curve come off the motion scale — \`motionTiming()\` from \`@ultimat3/ui/motion\` in TypeScript — never a literal | \`raw-motion\`, \`raw-motion-script\` |
| Motion adapter | animation through \`@ultimat3/ui/motion\` and \`@ultimat3/effects\`, never an animation or shader library | \`motion-adapter\` |
| Frame loops | \`frameLoop(tick, { el })\` from \`@ultimat3/ui/motion\`, never a bare \`requestAnimationFrame(\`; a \`// why:\` admits one | \`raw-frame-loop\` |
| Effects | a \`<canvas>\` or WebGL context only inside \`EffectCanvas\` (\`@ultimat3/effects\`), whose \`fallback\` is required | \`effect-without-fallback\` |
| Classes | a class a component reads off its stylesheet is one that sheet compiles | \`undefined-style-class\` |
| Native attributes | a native JSX tag spells DOM attributes in lowercase (\`minlength\`, \`tabindex\`), never Solid 1's camelCase | \`legacy-jsx-attribute\` |
| Properties | a custom property a stylesheet reads is one the app declares | \`undeclared-custom-property\` |
| Interaction | a click is answered by a control — never a \`<div onClick>\`, and never a \`role=\` where the native tag exists | \`semantic-interactive\` |
| Focus | \`outline: none\` replaces the ring in the same rule or the one beside it, or it does not remove it | \`focus-visible\` |
| Images | every image carries width + height or an aspect-ratio, and the priority one is never \`loading="lazy"\` | \`image-dimensions\` |
| Motion | animate \`transform\` and \`opacity\` — never a layout property, never \`transition: all\`; reorder with \`layout()\` from \`@ultimat3/ui/motion\` | \`animated-layout-property\`, \`animated-layout-script\` |
| Islands | every \`*.island.tsx\` has a sibling \`*.island.states.ts\`, so \`bunx x shot --island\` can photograph its failures | \`island-without-states\` |
| Island mounts | a \`mount\` replaces its server markup through \`mountOver\`, so a render that throws shows the server's HTML, not a blank box | \`island-mount-clears\` |
| Image | a file the image ships imports no devDependency, test or dockerignored path; reported | \`fixture-in-image\`, \`image-excluded-import\` |
| Links | a literal internal link names a route in \`x.manifest.json\`; reported | \`internal-href\` |
| Dialogs | a raw \`<dialog>\` takes \`closedby="any"\` (or is \`<Dialog>\`), its box unpadded; reported | \`dialog-light-dismiss\` |
| Reduced motion | a moved box, scroll timeline or \`@view-transition\` sits in \`prefers-reduced-motion: no-preference\`; reported | \`motion-reduced\` |
| States | a state that repaints the background restates \`color\`; reported | \`state-colour\` |
| Size | one file, one job — ${LINE_CEILING} lines of reviewable logic, and split past it | \`X_FILE_TOO_LONG\` |

Each lowercase name is a guard the framework ships, run on \`bunx x verify\`'s \`boundaries\` step
from the installed version. \`guards/shipped.json\` sets one's severity (\`"warning"\`, \`"off"\`);
\`bunx x g guard <name>\` writes this app's own into \`guards/\`.

The last five rows are about what this app is like to USE, and each is decidable from the file
alone — which is why they are those five and not the many that are not. A role is a promise:
\`role="button"\` obliges you to answer Space, Enter, focus and disabled, and the native element
already does. Only \`transform\` and \`opacity\` animate without a layout pass. An image with no box
moves everything under it when its bytes land.

Size is a hard line and not a style note: past ${LINE_CEILING} lines a file has stopped being the
unit of review, and \`bunx x verify\` refuses it. The one exemption is a file that is nothing but re-exports —
it has one job by construction, and its length tracks the API's size rather than its complexity;
one statement of logic in such a file re-arms the ceiling on the same save.

Coverage counts execution, not validation: 100% is reachable with zero assertions, and a covered
branch whose test cannot fail is worse than an uncovered one, because it reads as done. An
\`exclude\` entry under \`coverage\` is for code a unit test cannot execute — an island's
browser-only mount, a container entry point — carries its \`why\`, and is printed by \`bunx x doctor\`.

Every test the scaffold and the generators write is the idiom to copy. A \`*.live.test.ts\` runs
on a real Postgres, a \`*.e2e.test.ts\` in a real browser; the rest on \`unit\`, in memory.

A suite that needs a real server reads it from \`docker/test-services.env\`: Postgres 18, Redis, NATS
and S3 from \`docker/docker-compose.test.yml\`, in RAM, with durability and logging off.
\`bun run verify\` starts it itself when nothing answers at \`TEST_DATABASE_URL\` and Docker is
there; by hand it is \`docker compose -f docker/docker-compose.test.yml up -d --wait\` then
\`set -a; . docker/test-services.env; set +a\`. A resource a test opens is held with
\`await using\` — \`await using db = await acquireWorkerDatabase()\` drops its database however
the test ends:

| What | How its test runs it | Copy from |
|---|---|---|
| a page | \`renderRoute(page, { url, actor })\` — \`load\`, \`meta\` and the page on one resolution; assert on \`view.text\`, \`view.html\`, \`view.meta\`, \`view.islands\` | \`apps/web/app/dashboard/page.test.ts\` |
| a component | \`renderView(Component, props)\` | \`apps/web/shared/shell.test.ts\` |
| an island | \`mountIsland\`, once per state its \`*.island.states.ts\` declares | \`apps/web/shared/theme-toggle.island.test.ts\` |
| an action or a query | \`target.as(actor, input)\` — the refusal first, then what it answers | \`apps/web/api/health.test.ts\` |
| a job, a task, a backfill | \`test('…', async ({ runJobs }) => …)\` — a worker in this process; assert on \`trace.steps\` and each run's \`outcome\` | what \`bunx x g job\` writes |
| a repo, a seed | as an actor, \`runWithContext(ctxOf({ actor }), …)\`, with \`driver.reset?.()\` after each | \`packages/db/src/seed.test.ts\` |

Money is the one row with no guard, deliberately: a float has no static signature a text rule can
see, and the type already fires — measured, \`price: 19.99\` in a seed is
\`TS2322: Type 'number' is not assignable to type 'MoneyInput'\`. A guard that pretended to check
it would be worse than the type that really does.

Commands: \`bun run setup\`, \`bun run dev\`, \`bun run verify\`, \`bunx x g <primitive>\`,
\`bunx x g guard <name>\`, \`bunx x db branch create <name>\`, \`bunx x doctor\`. \`setup\` is
\`bin/setup.ts\`, a file Bun runs, so all three are the same command in PowerShell, cmd and bash.

- \`bunx x g --help\` lists every generator kind, and is the only place that list is stated.
- Destructive database work goes in a branch, \`bunx x db branch create <name>\`, never the shared
  dev database.
- \`bunx x db gen\` also writes \`packages/db/schema/\`, the whole schema as SQL, one file per
  table: read it, never edit it. \`bunx x verify\` fails with \`X_SCHEMA_DUMP_DRIFT\` when it is not
  what the migrations produce, and \`bunx x db gen\` rewrites it.
- \`bunx x doctor\` explains a broken environment and prints the fix for every finding.
- \`.claude/\` holds the agent kit that reads this file: five skills, five boundary-scoped agents.
  Managed: \`bunx x kit\` rewrites them, an edit in place is \`X_KIT_DRIFT\`; yours go in \`app-*\`.

## Visual quality

\`apps/web/DESIGN.md\` is this app's design — tokens, type, motion, sources — read before rendering.

| Rule | Refused by |
|---|---|
| every colour pair a theme changes meets WCAG 2.2 AA | \`defineTheme\`: \`X_UI_CONTRAST_INSUFFICIENT\` |
| motion is optional: loops and effects stop for reduced motion, a hidden tab and \`MotionToggle\` | \`raw-frame-loop\`, \`motion-adapter\` |
| an effect's static frame renders first, so \`site/\` stays 0kb JS | \`effect-without-fallback\`, the \`budgets\` step |
| a look is matched by measurement: \`bunx x shot <route> --against .x/design/<slug>\` | recorded, never gating |

## Agent tools

| Tool | What it answers | How to reach it |
|---|---|---|
| \`x.manifest.json\` | every route, action, query, job and policy, generated — read it before searching the tree | \`bunx x manifest\` rewrites it |
| \`bunx x impact <file|primitive> --json\` · \`bunx x graph --json\` | what an edit reaches, and the app as one graph (declared, import and observed edges) | rebuilt on every call |
| \`.mcp.json\` | the dev tools over MCP: routes, schema, policies, the database, tests, the gate — \`bunx x mcp tools\` lists them | a client that reads \`.mcp.json\` starts it; from any other, run \`bunx @ultimat3/cli mcp serve --transport stdio\` here |
| \`POST /mcp\` | this app's own tools — every action declaring \`mcp: { expose: true }\` — for a remote agent | \`apps/web/mcp.ts\`; under \`bun run dev\`, \`Authorization: Bearer dev-agent.admin\`, else an API key |
| \`.claude/skills/\` | \`feature\` (hive, one PR, done when merged), \`planx\`, \`verify\`, \`upgrade\`, \`design-research\` | plain markdown any agent can follow; \`bunx x kit\` keeps them current |

Project notes for ${app.kebab}: replace this line with the conventions a newcomer could not guess.
`;

const readme = (app: NameSet): string => `# ${app.pascal}

Built with [Ultimate](https://github.com/developerz-ai/ultimate). Bun-only, Postgres, SolidJS.

## 🚀 Start

\`\`\`sh
bun run setup   # prerequisites, deps, env, the first migration, migrate, seed, the manifest
bun run dev     # all roles in one process, embedded Postgres, /_x mounted
bun run verify  # the gate: typecheck, lint, boundaries, tests, drift, budgets (it builds to weigh)
\`\`\`

Tests against real servers — Postgres 18, Redis, NATS, S3, in RAM and silent, as CI runs them.
\`bun run verify\` starts them when nothing answers and Docker is there; by hand:

\`\`\`sh
docker compose -f docker/docker-compose.test.yml up -d --wait
set -a; . docker/test-services.env; set +a
bun run verify
\`\`\`

\`packages/db/migrations\` starts empty and \`x db gen\` is its only writer — \`bun run setup\` runs
\`x db gen "initial"\` for you on a fresh clone. Until it has, \`x verify\`'s \`drift\` step is red
with \`X_DB_DRIFT\`, and that is the fix it names.

**Merging two features:** two branches' \`x g\` output merges with no hand edit once \`bun run setup\`
has run (\`x merge-driver install\`). After the merge run \`bunx x manifest\`. A conflict that remains
(\`git diff --name-only --diff-filter=U\`) is a real one: both branches changed the same existing line.

## 🌍 Online

Any host that builds a Dockerfile runs this app: \`docker/Dockerfile\` is one image for every role.
Commit what \`bun run setup\` wrote first — the lockfile, the migration, the manifest.

| You have | Read |
|---|---|
| a GitHub repository and no server | one file, one click, then every push deploys: \`bunx x docs "deploy to render"\` |
| a box with Docker | \`bunx x env init --production\`, \`bunx x build --target docker\`, \`bunx x deploy\` |
| a cluster, or another host | [Deploy recipes](https://github.com/developerz-ai/ultimate/wiki/Deploy-Recipes), [\`docker/README.md\`](docker/README.md) |

Then \`bunx x deploy verify --url https://<host>\` says whether that address serves this build. The
build id is the manifest's: after a push that changed no route, action, job or schema it is the same one,
so which commit is live is the host's own page to say.

**Your AI client can use it.** The app serves its actions as tools at \`https://<host>/mcp\`: describe
one with \`mcp: { expose: true, description: '…' }\`, issue a key with \`bunx x token create\` where the
app runs, and give the client both. Step by step: \`bunx x docs "connect an AI client"\`.

## 🗺 Layout

| Path | Holds |
|---|---|
| \`apps/web/site\` | static/isr, 0kb JS, SEO-critical |
| \`apps/web/app\` | authed, streaming, realtime |
| \`apps/web/api\` | actions only |
| \`apps/web/shared\` | tokens, primitives, actor type — a leaf |
| \`apps/admin\` | generated admin dashboard, MCP on |
| \`packages/*\` | domain, db, i18n, ui, mcp |
| \`app.config.ts\` | the one config file |
| \`x.manifest.json\` | generated facts: routes, actions, jobs, policies |
| \`.mcp.json\` | MCP client config: the dev tools, \`bunx @ultimat3/cli mcp serve --transport stdio\` |
| \`apps/web/mcp.ts\` | the app's own \`POST /mcp\`: exposed actions, behind a bearer token |
| \`.github/workflows/ci.yml\` | on push and pull request: \`bun run verify plan\` cuts the gate into parts, each runner runs \`bun run setup\` then its \`bun run verify --only …\`, and \`bun run verify merge\` folds them into the one verdict |
| \`.github/workflows/ci.yml\`, weekly | the same gate on the default branch, so a quiet repository still learns the world moved; a red run keeps one issue open until the next green one |
| \`.github/workflows/ci.yml\`, on a push | a tree a green run already proved (its pull request, a revert) is not gated twice; Markdown alone in the root, \`docs/\` or \`wiki/\` runs the steps that read it. A re-run, the weekly run and any doubt run the whole gate |
| \`.github/workflows/image.yml\` | after a green \`ci\` on the default branch: \`docker/Dockerfile\` to \`ghcr.io\`, tagged \`sha-<7>\`, always on \`ubuntu-latest\` (bash and Docker). \`ci.yml\` runs on \`vars.CI_RUNNER\`, default \`ubuntu-latest\` |
| another registry | \`gh variable set IMAGE_REGISTRY\` (its host), \`IMAGE_REPOSITORY\` and \`IMAGE_REGISTRY_USERNAME\`, then \`gh secret set IMAGE_REGISTRY_PASSWORD\`. Unset: \`ghcr.io\` with the job's own token |
`;

/** The dev stack's Compose project, as `docker/docker-compose.dev.yml` names it. */
export const devProjectName = (app: NameSet): string => `${app.kebab}-dev`;

/**
 * The dev compose file's `name:` and the comment over it. Unnamed, Compose calls the project after
 * the file's directory — `docker` in every app — and two apps' dev stacks on one machine are one.
 */
export const devProjectBlock = (app: NameSet): string => `#
# The project is named, never derived: Compose would call it after this directory, \`docker\`, and
# every app's dev stack on one machine would be one project, each \`up\` taking over the other's.
name: ${devProjectName(app)}

`;

const composeDev = (
  app: NameSet,
): string => `# Optional: x dev needs none of this. Use it when you want a real Postgres, NATS and S3 locally:
#
#   docker compose -f docker/docker-compose.dev.yml up -d
#   DATABASE_URL=postgres://postgres:${app.kebab}@127.0.0.1:5432/${app.kebab} NATS_URL=nats://127.0.0.1:4222 \\
#   S3_ENDPOINT=http://127.0.0.1:9000 S3_BUCKET=${app.kebab} S3_FORCE_PATH_STYLE=1 \\
#   S3_ACCESS_KEY_ID=${app.kebab} S3_SECRET_ACCESS_KEY=${app.kebab}-dev x dev
#
# Every published port binds 127.0.0.1, not 0.0.0.0. This stack ships its credentials in the file,
# as a dev stack reasonably does — so the short form \`'5432:5432'\` would put an authenticated
# database and an open object store on every interface this machine has, including the café wifi.
# Docker publishes a port by writing DNAT rules, so a host firewall does not stop it. To reach this
# stack from another machine, put a tunnel in front of it (\`ssh -L\`) rather than widening the bind;
# production topology is docker-compose.prod.yml, and it is a different file for a reason.
${devProjectBlock(app)}services:
  db:
    image: ${POSTGRES_IMAGE}
    environment:
      POSTGRES_PASSWORD: ${app.kebab}
      POSTGRES_DB: ${app.kebab}
    ports: ['127.0.0.1:5432:5432']
    healthcheck:
      test: ['CMD-SHELL', 'pg_isready -U postgres']
      interval: 5s
  nats:
    image: ${NATS_IMAGE}
    command: ['-js']
    ports: ['127.0.0.1:4222:4222']
  # Versity S3 Gateway over a directory: a directory under /data is a bucket, so the volume mounted
  # at /data/${app.kebab} IS the bucket — ready on the first \`up\`, no CreateBucket call. It checks
  # the region a request was signed for, and an app that sets no S3_REGION signs for \`auto\` — so
  # that is this gateway's region. A server for a laptop; production is any S3-compatible endpoint.
  s3:
    image: ${S3_GATEWAY_IMAGE}
    environment:
      VGW_BACKEND: posix
      VGW_BACKEND_ARG: /data
      VGW_PORT: ':9000'
      VGW_REGION: auto
      ROOT_ACCESS_KEY: ${app.kebab}
      ROOT_SECRET_KEY: ${app.kebab}-dev
    ports: ['127.0.0.1:9000:9000']
    volumes: ['s3bucket:/data/${app.kebab}']

volumes:
  s3bucket:
`;

/** Docs, shims and container files for a new app, in the order a reader meets them. */
export function docsFiles(app: NameSet, root?: string): readonly GeneratedFile[] {
  return [
    { path: 'README.md', contents: readme(app) },
    { path: 'CLAUDE.md', contents: conventions(app) },
    // A link, after its target. \`contents\` is the copy written only where the OS refuses a
    // symlink (Windows without the privilege): \`write-generated.ts\` decides, never this list.
    { path: 'AGENTS.md', contents: conventions(app), link: 'CLAUDE.md' },
    // The one MCP client config — what AGENTS.md's "Agent tools" block names first.
    mcpJsonFile(app),
    // The script `bun run setup` runs — TypeScript, so one file per OS.
    ...binFiles(),
    { path: 'docker/docker-compose.dev.yml', contents: composeDev(app) },
    // What the suites run against — in RAM, silent; ci.yml starts it before the gate.
    ...testServicesFiles(app, root),
    // The harness half of the same job AGENTS.md does. It lands in the app's own repo rather than
    // in a global config, so it is visible in the scaffold's diff and deletable in one line.
    ...claudeFiles(app),
    // The app's own design brief, never managed: the `web` agent reads it first.
    ...designFiles(app),
    // The same two commands `README.md` opens with, run by a machine that has never seen this
    // repository. Registered here and not in `scaffold-repo.ts` because it is documentation of the
    // gate in executable form, which is the job this file has.
    ...githubFiles(app),
    ...containerFiles(app),
  ];
}
