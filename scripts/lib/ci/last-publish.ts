#!/usr/bin/env bun
// Which commit did a deploy workflow last PUBLISH? Its newest run whose publishing job or step went
// green, never its newest green run: a run that passed an older commit over is green too, and what that
// commit changed never went out. It decides only whether a publish would change nothing; which commit
// may publish at all is asked of `main` (`main's tip, and no older commit`, in both workflows).
//
//   bun run scripts/lib/ci/last-publish.ts --workflow <file.yml> --published '<job or step name>'

// Imports nothing, on purpose, as `deploy-due.ts`: deploy-social-demo.yml's build job holds the
// registry credential and runs this on bun alone. Prints the commit or nothing and exits 0: no
// baseline is a doubt, and a doubt publishes main's tip.

/** Every ci.yml run on `main` starts a deploy run, so this is a few days of them. */
const RUN_LIMIT = 30;

/** `gh`'s standard output, or undefined when it refused. */
export type GhText = (args: readonly string[]) => Promise<string | undefined>;

const gh: GhText = async (args) => {
  const child = Bun.spawn(['gh', ...args], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'inherit',
    timeout: 60_000,
  });
  const text = await new Response(child.stdout).text();
  return (await child.exited) === 0 ? text : undefined;
};

interface Run {
  readonly id: number;
  readonly title: string;
}
interface Step {
  readonly name: string;
  readonly conclusion: string | null;
}

const rows = <Row>(text: string | undefined): readonly Row[] | undefined => {
  try {
    const parsed: unknown = JSON.parse(text ?? '');
    return Array.isArray(parsed) ? (parsed as Row[]) : undefined;
  } catch {
    return undefined;
  }
};

/**
 * The commit the newest publishing run names in its title (`run-name`), or undefined: none published
 * in the runs listed, or GitHub refused a call. A run is not passed over for a refusal: what it holds
 * may be the publish asked for, and the one before it is no answer. A red run counts when its
 * publishing went green: what failed after that was the check of it.
 */
export async function lastPublish(
  workflow: string,
  published: string,
  repo: string,
  ask: GhText = gh,
): Promise<string | undefined> {
  const list = ['run', 'list', '--repo', repo, '--workflow', workflow, '--branch', 'main'];
  const runs = rows<Run>(
    await ask([
      ...[...list, '--status', 'completed', '--limit', String(RUN_LIMIT)],
      ...['--json', 'databaseId,displayTitle,conclusion', '--jq'],
      '[.[] | select(.conclusion != "skipped") | {id: .databaseId, title: .displayTitle}]',
    ]),
  );
  for (const { id, title } of runs ?? []) {
    const steps = rows<Step>(
      await ask([
        ...['api', `repos/${repo}/actions/runs/${String(id)}/jobs?per_page=100`, '--jq'],
        '[.jobs[] | {name, conclusion}, (.steps[]? | {name, conclusion})]',
      ]),
    );
    if (steps === undefined) return undefined;
    if (steps.some((step) => step.name === published && step.conclusion === 'success')) {
      return /\b[0-9a-f]{40}$/.exec(title)?.[0];
    }
  }
  return undefined;
}

if (import.meta.main) {
  const argv = Bun.argv.slice(2);
  const given = (name: string): string => argv[argv.indexOf(name) + 1] ?? '';
  const repo = Bun.env['GITHUB_REPOSITORY'] ?? '';
  const sha = await lastPublish(given('--workflow'), given('--published'), repo);
  await Bun.write(Bun.stdout, `${sha ?? ''}\n`);
}
