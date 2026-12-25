# create-ultimate

Scaffold an Ultimate app — the monorepo, a seeded database and a green gate — with one command.

```sh
bunx create-ultimate myapp && cd myapp && bun run setup && bun run dev
```

Guide: [Getting started](https://github.com/developerz-ai/ultimate/wiki/Getting-Started).

`bun run setup` is the scaffold's own script (`bin/setup.ts`, run by Bun — the same command in
PowerShell, cmd and bash) and it is not optional: `x new` writes files and installs nothing (no
`node_modules`), so `bun run dev` and `bun run verify` before it stop and name it. As of 2026-12 it
runs six commands — `bun install`, `x merge-driver install`, `x db gen initial` (only while
`packages/db/migrations/` holds no `.sql`), `x db migrate`, `x db seed`, `x manifest` — and writes
`.env.development.local` when absent. Idempotent: safe to re-run after every pull. Source:
`packages/cli/src/templates/scaffold-bin.ts`.

The gate drives a real browser. On a machine with no Chrome, Chromium or Edge the scaffold ends with
the command that installs one, for this system and CPU; under `--json` it is `data.browser.install`.

Thin wrapper over `x new` — same templates, same flags, no second code path. Every `fix:` it
prints names `bunx create-ultimate …`, the command you typed. The name must match
`^[a-z][a-z0-9-]{1,63}$` (`defineConfig`'s rule): `bunx create-ultimate a` is `X_CLI_BAD_FLAG`.

| Flag | Does |
|---|---|
| `--dir <path>` | parent directory (default: cwd) |
| `--shape <shape>` | start from an app shape — `api`, `blog`, `dashboard`, `saas`, `agent`, `realtime`, `content`, `offline` ([Shapes](https://github.com/developerz-ai/ultimate/wiki/Shapes)); never with `--no-example`. Default: none — the dashboard and the example slice |
| `--no-example` | skip the example feature slice |
| `--no-git` | leave a bare directory; do not `git init` and commit |
| `--dry-run` | print the file list, write nothing |
| `--force` | write into a directory that already exists, holds no `app.config.ts` and none of the paths the scaffold writes (a fresh clone: `.git`, a `LICENSE`); one taken path (`README.md`, `package.json`, …) refuses the run with `X_GENERATE_CONFLICT` naming them, nothing written — never an overwrite |
| `--json` | machine-readable output |

## Opening a repro bundle

```sh
bunx create-ultimate repro bundle-req1.json --framework ../ultimate
```

A bug's `x repro <id> --bundle` file, opened into a scratch app `repro-<id>/`: the `x new` scaffold
(no example slice), the test under `repro/` importing the scratch app's db package, the bundle as
`repro/bundle.json`. **A bundle is untrusted input** — an issue attachment from anyone: only its
`subject` is read, checked field by field, and the test is rendered from it; the bundle's own
`reproducer` text is never written or run. With a framework checkout — `--framework <path>`, or the one cwd is inside —
every `@ultimat3/*` is a `file:` override onto its source. `repro` with no file is still an app named
`repro`. A file that is no `x-repro-bundle/1` bundle is `X_REPRO_BUNDLE_INVALID`; a directory that exists is `X_CLI_BAD_FLAG`.
It takes `--dir` (the parent, default cwd), `--framework` (the checkout to link; none found → the
registry) and `--json` — kept out of the table above, which is `x new`'s flags and nothing else.

What you get (`--dry-run --json` lists every file, `data.files`): `apps/web/{site,app,api,shared}`,
`apps/admin` with MCP on, `apps/{mobile,desktop}` placeholders, `packages/{domain,db,i18n,ui,mcp}`,
`bin/setup.ts`, `docker/` (Dockerfile, compose files, Helm chart), `guards/`, `.github/workflows/`,
`.claude/` (agents, skills, hooks), `CLAUDE.md` + `AGENTS.md`, `app.config.ts`, `x.verify.json` — a
landing page at 0kb JS, a streaming authed dashboard, and after `bun run setup` a seeded database and
`x verify` green.
