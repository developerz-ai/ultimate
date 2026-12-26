// `x build`'s declaration, apart from its body: the parser, `x help` and the `errors` step
// read it without loading `cmd-build.ts`, which `registry.ts` imports only when the command runs.

import type { CommandSpec } from './parse';

export const buildSpec: CommandSpec = {
  name: 'build',
  summary:
    'build a container image, a single binary, a prerendered static site, or the store an image boots from',
  usage:
    'x build --target docker|binary|static|prebuilt [--tag name] [--out path] [--platform bun-target] [--no-preflight] [--no-capture] [--json] | x build --record-lastmod [--json]',
  requiresApp: true,
  flags: [
    {
      name: 'target',
      type: 'string',
      summary:
        'docker | binary | static | prebuilt — prebuilt is the line a Dockerfile runs inside the image build',
      default: 'docker',
    },
    { name: 'tag', type: 'string', summary: 'image tag (docker target)' },
    { name: 'out', type: 'string', summary: 'output path (binary and static targets)' },
    {
      name: 'platform',
      type: 'string',
      summary:
        "binary target only: bun-linux-x64 | bun-linux-arm64 | bun-windows-x64 | bun-darwin-arm64 — Bun's --target; a Windows build is written as <out>.exe",
    },
    {
      name: 'preflight',
      type: 'boolean',
      summary:
        '--no-preflight skips the six static gate steps (typecheck, lint, boundaries, filesize, package-shape, errors) — only when `x verify` runs right after, as in `x build --no-preflight && x verify`',
    },
    {
      name: 'record-lastmod',
      type: 'boolean',
      summary:
        "builds nothing: writes each page's git date to apps/web/.sitemap-lastmod.json, for an image x does not build (docker/build-push-action) — seo.sitemap.lastmod: 'git', from a full clone",
    },
    {
      name: 'capture',
      type: 'boolean',
      summary:
        "static target only: --no-capture stamps every og.capture card's og:image tags and photographs none, so no browser is needed — what `x verify`'s own build passes; a deployable build takes the pictures",
    },
  ],
};
