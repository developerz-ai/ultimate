// `x deploy --method kustomize`: the chart's objects as a kustomize base + `overlays/production`,
// written to `--emit <dir>` and applied by whatever the operator runs (kubectl, Argo CD, Flux). The
// facts are the helm path's own — `values.yaml` plus the exact `--set` pairs `helm upgrade` gets.

// why: Bun exposes no path-join primitive; the emit directory and the chart's files are joined.
import { isAbsolute, join } from 'node:path';
import { isJsonObject } from '@ultimat3/core';
import { loadAppConfig } from './app-config-load';
import { planDeploy } from './cmd-deploy';
import { readHelmDrainOverrides } from './cmd-deploy-drain';
import {
  HELM_DEFAULT_TIMEOUT,
  readHelmTimeout,
  readLabel,
  readReleaseName,
} from './cmd-deploy-helm';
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
import { migrateJob } from './templates/scaffold-kustomize-objects';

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

/** Empty unless the Job's Complete condition is True: terminal for good, never running again. */
const COMPLETE = 'jsonpath={.status.conditions[?(@.type=="Complete")].status}';

/**
 * The apply, a POSIX `sh` subshell: render the overlay ONCE to a temp file, then migrate alone,
 * waited on, then the roles from that same snapshot — so a re-emit while it waits changes nothing
 * it applies, and a rollback the older ledger refuses submits no older pod. The Job is named by its
 * image, so a rollback names that release's Job again: deleted first only once Complete is True (a
 * finished one left in place would apply unchanged and never rerun the ledger check), never one
 * still running or terminating its pods — a second apply waits on that instead.
 */
export function applyLine(
  overlay: string,
  migrateJob: string | undefined,
  namespace: string | undefined,
  timeout: string,
): string {
  if (migrateJob === undefined) return `kubectl apply -k ${quoteArg(overlay)}`;
  const ns = namespace === undefined ? '' : ` -n ${quoteArg(namespace)}`;
  const job = quoteArg(migrateJob);
  const steps = [
    'set -e',
    'F=$(mktemp)',
    `trap 'rm -f "$F"' EXIT`,
    `kubectl kustomize ${quoteArg(overlay)} > "$F"`,
    `if [ "$(kubectl get job${ns} ${job} --ignore-not-found -o ${quoteArg(COMPLETE)})" = True ]`,
    `then kubectl delete job${ns} ${job}`,
    'fi',
    `kubectl apply -f "$F" -l app.kubernetes.io/component=migrate`,
    `kubectl wait${ns} --for=condition=complete ${quoteArg(`job/${migrateJob}`)} --timeout=${quoteArg(timeout)}`,
    'kubectl apply -f "$F"',
  ];
  return `( ${steps.join('; ')} )`;
}

/** `--timeout`: how long the apply line waits on the migrate Job, helm's own duration grammar. */
function readWait(raw: string | undefined): string {
  try {
    return readHelmTimeout(raw);
  } catch (error) {
    if (!(error instanceof BadFlagError)) throw error;
    throw new BadFlagError({
      flag: 'timeout',
      command: 'deploy',
      reason: 'it is not a positive duration such as 15m, 900s or 1h30m, which kubectl wait reads',
      fix: 'x deploy --method kustomize --timeout 15m --json',
    });
  }
}

export async function runDeployKustomize(
  ctx: CommandContext,
  root: string,
  image: string,
): Promise<CommandResult> {
  const wait = readWait(flagString(ctx.args, 'timeout'));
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
  const job = migrateJob(facts)?.['metadata'];
  const name = isJsonObject(job) && typeof job['name'] === 'string' ? job['name'] : undefined;
  const apply = applyLine(overlay, name, namespace, wait);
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
        migrateJob: name ?? null,
      },
      lines: [
        ...files.map((file) => `  ${join(shown, file.path)}`),
        msg('cli.deploy.kustomizeApply', { command: apply }),
      ],
    },
  );
}
