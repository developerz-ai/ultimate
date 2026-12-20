// `x deploy --method kustomize`: the chart's objects as a kustomize base + `overlays/production`,
// written to `--emit <dir>` and applied by whatever the operator runs (kubectl, Argo CD, Flux). The
// facts are the helm path's own — `values.yaml` plus the exact `--set` pairs `helm upgrade` gets.

// why: Bun exposes no path-join primitive; the emit directory and the chart's files are joined.
import { isAbsolute, join } from 'node:path';
import { isJsonObject } from '@ultimat3/core';
import { loadAppConfig } from './app-config-load';
import { planDeploy } from './cmd-deploy';
import { readHelmDrainOverrides } from './cmd-deploy-drain';
import { HELM_DEFAULT_TIMEOUT, readLabel, readReleaseName } from './cmd-deploy-helm';
import { writeContained } from './cmd-deploy-kustomize-write';
import type { CommandContext } from './command';
import { ok } from './command';
import { BadFlagError } from './errors';
import { msg } from './messages';
import type { CommandResult } from './output';
import { flagBool, flagString } from './parse';
import { posixRelative } from './posix-path';
import { quoteArg } from './shell-quote';
import { names } from './templates/naming';
import { helmFiles } from './templates/scaffold-helm';
import { kustomizeFiles } from './templates/scaffold-kustomize';
import { applySets, deployFacts } from './templates/scaffold-kustomize-facts';

/** Beside `docker/helm`, the other projection of the same chart. */
export const KUSTOMIZE_DEFAULT_DIR = 'docker/kustomize';

/** The `--set`/`--set-string` pairs out of a helm argv, in order. */
export function setPairs(argv: readonly string[]): readonly string[] {
  return argv.flatMap((word, index) =>
    (word === '--set' || word === '--set-string') && index + 1 < argv.length
      ? [word, argv[index + 1] ?? '']
      : [],
  );
}

/**
 * The app's chart file, or — for an app that never kept `docker/helm` — the one `x new` writes for
 * it: the chart's defaults are the facts either way, never a third set.
 */
async function chartInput(
  root: string,
  file: string,
  app: string,
): Promise<Record<string, unknown>> {
  const own = Bun.file(join(root, 'docker', 'helm', file));
  const text = (await own.exists())
    ? await own.text()
    : String(helmFiles(names(app)).find((entry) => entry.path === `docker/helm/${file}`)?.contents);
  const parsed: unknown = Bun.YAML.parse(text);
  return isJsonObject(parsed) ? parsed : {};
}

/**
 * The apply, after deleting the release's last migrate Job. The Job is named by its image, so a
 * rollback re-emits the older image's name: were that Job still there (kubectl prunes nothing),
 * the apply would leave it as it is and the older build's migrate — the ledger check a rollback
 * exists for — would never run. Deleted first, every apply migrates, as every `helm upgrade` does.
 */
export function applyLine(
  overlay: string,
  migrateRelease: string | undefined,
  namespace: string | undefined,
): string {
  const apply = `kubectl apply -k ${quoteArg(overlay)}`;
  if (migrateRelease === undefined) return apply;
  const ns = namespace === undefined ? '' : ` -n ${quoteArg(namespace)}`;
  const selector = `app.kubernetes.io/instance=${migrateRelease},app.kubernetes.io/component=migrate`;
  return `kubectl delete job${ns} -l ${quoteArg(selector)} --ignore-not-found && ${apply}`;
}

export async function runDeployKustomize(
  ctx: CommandContext,
  root: string,
  image: string,
): Promise<CommandResult> {
  // `--timeout` is how long helm WAITS; this method runs nothing, so it would be an unread knob.
  if (flagString(ctx.args, 'timeout') !== undefined) {
    throw new BadFlagError({
      flag: 'timeout',
      command: 'deploy',
      reason: '--method kustomize writes manifests and waits on nothing; the applier owns the wait',
      fix: 'x deploy --method kustomize --emit docker/kustomize --json',
    });
  }
  const release = await readReleaseName(root, flagString(ctx.args, 'release'));
  const raw = flagString(ctx.args, 'namespace');
  const namespace = raw === undefined ? undefined : readLabel('namespace', raw);
  // The helm plan, built and never run: its image checks refuse what the chart cannot express, and
  // its argv IS the override list — so the two methods cannot read different facts.
  const helm = planDeploy(image, 'helm', root, {
    release,
    namespace,
    timeout: HELM_DEFAULT_TIMEOUT,
    drain: await readHelmDrainOverrides(root),
  });
  const config = await loadAppConfig(root).catch(() => undefined);
  const app = typeof config?.name === 'string' && config.name !== '' ? config.name : release;
  const facts = deployFacts({
    values: applySets(
      await chartInput(root, 'values.yaml', app),
      setPairs(helm.steps[0]?.command ?? []),
    ),
    chart: await chartInput(root, 'Chart.yaml', app),
    release,
  });
  const emit = flagString(ctx.args, 'emit') ?? KUSTOMIZE_DEFAULT_DIR;
  const dir = isAbsolute(emit) ? emit : join(root, emit);
  const files = kustomizeFiles(facts, { namespace });
  const dryRun = flagBool(ctx.args, 'dry-run');
  if (!dryRun) await writeContained(dir, files);
  const shown = posixRelative(root, dir) || '.';
  // Shown and pasted into the apply command: `/` on every OS, as `posixRelative` gave it.
  const overlay = `${shown}/overlays/production`;
  const apply = applyLine(overlay, facts.migrate === undefined ? undefined : release, namespace);
  return ok(
    'deploy',
    msg(dryRun ? 'cli.deploy.kustomizePlanned' : 'cli.deploy.kustomizeEmitted', {
      count: files.length,
      dir: shown,
    }),
    {
      data: {
        method: 'kustomize',
        image: facts.image,
        release,
        namespace: namespace ?? null,
        emit: shown,
        written: !dryRun,
        files: files.map((file) => join(shown, file.path)),
        apply,
      },
      lines: [
        ...files.map((file) => `  ${join(shown, file.path)}`),
        msg('cli.deploy.kustomizeApply', { command: apply }),
      ],
    },
  );
}
