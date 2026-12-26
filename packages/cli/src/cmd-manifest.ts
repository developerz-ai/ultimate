// `x manifest` — regenerate x.manifest.json and openapi.json from the code. Facts are generated,
// conventions are hand-written: nothing in this file writes prose, and nothing else in the app is
// allowed to hand-edit these two files.

// why: Bun ships no path API; `join` builds the host-separator path to the manifest file.
import { join } from 'node:path';
import type { Manifest } from '@ultimat3/manifest';
import { MANIFEST_FILENAME } from '@ultimat3/manifest';
import { writeAppArtifacts } from './app-artifacts';
import { misplacedRouteFindings } from './app-boundaries-route-files';
import { appManifest } from './app-manifest';
import { requireAppRoot } from './app-root';
import { manifestSpec } from './cmd-manifest-spec';
import type { CliCommand, CommandContext } from './command';
import { manifestStaleness } from './manifest-staleness';
import { msg } from './messages';
import type { CommandResult, JsonValue } from './output';
import { flagBool } from './parse';

const countsOf = (manifest: Manifest): JsonValue => ({
  routes: manifest.routes.length,
  actions: manifest.actions.length,
  mutators: manifest.actions.filter((action) => action.mutator === true).length,
  queries: manifest.queries.length,
  jobs: manifest.jobs.length,
  tasks: manifest.tasks.length,
  entities: manifest.entities.length,
  policies: manifest.policies.length,
});

export const manifestCommand: CliCommand = {
  spec: manifestSpec,
  async run(ctx: CommandContext): Promise<CommandResult> {
    const root = requireAppRoot('manifest', ctx.cwd).dir;
    const { manifest, findings } = await appManifest(root);
    const counts = countsOf(manifest);
    // The page the manifest does not hold, beside a verdict it is no part of: `x dev`'s own warning.
    const misplaced = await misplacedRouteFindings(root);

    if (flagBool(ctx.args, 'check')) {
      // The gate's own check, through its function (`manifest-staleness.ts`): both files this
      // command writes, and the same code for each condition `x verify`'s `manifest` step gives.
      const stale = await manifestStaleness(root, manifest);
      return {
        ok: stale.length === 0 && findings.length === 0,
        command: 'manifest',
        summary: stale.length === 0 ? msg('cli.manifest.fresh') : msg('cli.manifest.stale'),
        findings: [...findings, ...stale, ...misplaced],
        data: { buildId: manifest.buildId, counts },
      };
    }

    // A module that would not load is omitted from the registries, so this projection describes a
    // subset of the app — and `x.manifest.json` is the compatibility contract. Write nothing.
    if (findings.length > 0) {
      return {
        ok: false,
        command: 'manifest',
        summary: msg('cli.manifest.blocked', { count: findings.length }),
        findings: [...findings, ...misplaced],
        data: { buildId: manifest.buildId, counts },
      };
    }

    await writeAppArtifacts(root, manifest, {
      openapi: ctx.args.flags.get('openapi') !== false,
      onlyExisting: false,
    });
    const path = join(root, MANIFEST_FILENAME);
    return {
      ok: true,
      command: 'manifest',
      summary: msg('cli.manifest.wrote', {
        path: MANIFEST_FILENAME,
        routes: manifest.routes.length,
        actions: manifest.actions.length,
      }),
      findings: misplaced,
      data: { path, buildId: manifest.buildId, counts },
    };
  },
};
