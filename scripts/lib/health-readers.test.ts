// The default readers of the health checkup, driven through the runner seam: the argv row 4 asks
// for is read off the stub, so a regression in the requested field set reds here, and a run that
// ended badly is judged over what the reader actually read.

import { describe, expect, test } from 'bun:test';
import { quoteArg } from '../../packages/cli/src/shell-quote';
import { healthAt, ROW_COMMANDS } from '../health';
import { healthyReaders } from './health-fixture';
import { narrowRuns } from './health-narrow';
import { judgeNextSync, NEXT_SYNC_COMMAND } from './health-next-sync';
import type { GhRunner } from './health-readers';
import { defaultReaders, jsonDocument, TAG_RUN_FIELDS } from './health-readers';
import { tagRunsVerdict } from './health-rule';
import type { RunResult } from './run';

const SHA = 'a'.repeat(40);
const URL = 'https://github.com/ultimate/ultimate/actions/runs/4242';

/** A `gh` placeholder like `repos/{owner}/{repo}/pages` is a literal in the row, not a shell word. */
const unquotePlaceholder = (word: string): string =>
  word === "'repos/{owner}/{repo}/pages'" ? word.slice(1, -1) : word;

/** The inferred command line, quoted word by word: a space-bearing arg stays one shell word. */
const commandLine = (argv: readonly string[]) =>
  `gh ${argv.map((word) => unquotePlaceholder(quoteArg(word))).join(' ')}`;

/** A runner that records the argv it was asked for and answers by call order. */
const stubRunner = (document: string, ...following: string[]) => {
  const asked: string[][] = [];
  const runner: GhRunner = async (args) => {
    asked.push([...args]);
    const answer: RunResult = {
      command: ['gh', ...args],
      code: 0,
      ok: true,
      output: [document, ...following][asked.length - 1] ?? document,
      durationMs: 1,
      timedOut: false,
    };
    return answer;
  };
  return { asked, runner };
};

describe('unit · health-readers · the tag-runs reader', () => {
  test('it asks for exactly the fields a filing needs', async () => {
    const stub = stubRunner('[]');
    const readers = defaultReaders('.', stub.runner);
    await readers['tag-runs-ended-well']();
    expect(stub.asked.length).toBe(1);
    expect(stub.asked[0]?.join(' ')).toBe(
      `run list --workflow release-tag.yml --limit 5 --json ${TAG_RUN_FIELDS}`,
    );
    // The field list itself, read off the argv: a query that asked for less would still print the
    // command above, so the pin is on the `--json` value.
    const argv = stub.asked[0] ?? [];
    expect(argv[argv.indexOf('--json') + 1]).toBe(
      'status,conclusion,databaseId,displayTitle,headSha,url,createdAt',
    );
  });

  for (const conclusion of ['failure', 'cancelled', 'timed_out'] as const) {
    test(`a run that ended ${conclusion} carries the filing evidence`, async () => {
      const document = JSON.stringify([
        {
          databaseId: 4242,
          status: 'completed',
          conclusion,
          displayTitle: 'Tag v3.1.0',
          headSha: SHA,
          url: URL,
          createdAt: '2026-10-23T09:00:00Z',
        },
      ]);
      const stub = stubRunner(document);
      const readers = defaultReaders('.', stub.runner);
      const read = await readers['tag-runs-ended-well']();
      const verdict = tagRunsVerdict({ runs: narrowRuns(read.runs) });
      expect(verdict.verdict).toBe('unhealthy');
      expect(verdict.id).toBe(4242);
      expect(verdict.url).toBe(URL);
      expect(verdict.title).toBe('Tag v3.1.0');
      expect(verdict.createdAt).toBe('2026-10-23T09:00:00Z');
      expect(verdict.headSha).toBe(SHA);
      expect(verdict.status).toBe('completed');
      expect(verdict.conclusion).toBe(conclusion);
    });
  }
});

describe('unit · health-readers · every gh row spawns the command its refusal quotes', () => {
  test('a legacy successful next-sync run preserves the health report without using headSha', async () => {
    const createdAt = new Date().toISOString();
    const stub = stubRunner(
      JSON.stringify([
        {
          databaseId: 42,
          conclusion: 'success',
          status: 'completed',
          headBranch: 'main',
          headSha: SHA,
          createdAt,
        },
      ]),
      JSON.stringify({ jobs: [{ name: 'merge' }, { name: 'push' }, { name: 'report' }] }),
      '0\n',
    );
    const readers = defaultReaders('.', stub.runner);
    const result = await healthAt('.', {
      ...healthyReaders(createdAt),
      'next-sync': readers['next-sync'],
    });
    expect(result).toMatchObject({
      ok: true,
      data: {
        healthy: false,
        rows: expect.arrayContaining([
          expect.objectContaining({
            row: 'next-sync',
            id: 42,
            verdict: 'unverdicted',
            fix: 'gh workflow run next-sync.yml --ref main',
          }),
          expect.objectContaining({ row: 'main-green', verdict: 'healthy' }),
        ]),
      },
    });
    expect(stub.asked).toHaveLength(2);
  });
  test('a newer attempted main conflict is unhealthy even when next holds the recorded run revision', async () => {
    const attempted = 'b'.repeat(40);
    const runs = [
      {
        databaseId: 42,
        conclusion: 'success',
        status: 'completed',
        headBranch: 'main',
        headSha: SHA,
        createdAt: '2026-12-27T00:00:00Z',
      },
    ];
    const runner: GhRunner = async (args) => ({
      command: args,
      code: 0,
      ok: true,
      durationMs: 1,
      timedOut: false,
      output:
        args[0] === 'api'
          ? '0\n'
          : args[1] === 'view'
            ? JSON.stringify({
                jobs: [{ name: `next-sync evidence main=${attempted} blocked=conflict` }],
              })
            : JSON.stringify(runs),
    });
    const read = await defaultReaders('.', runner)['next-sync']();
    expect(read).toMatchObject({ mergeSha: attempted, blocked: 'conflict' });
    expect(judgeNextSync(read, Date.parse('2026-12-27T01:00:00Z'))).toMatchObject({
      verdict: 'unhealthy',
      fix: expect.stringContaining('gh issue'),
    });
  });
  // The brief's table and the refusals quote ROW_COMMANDS; a reader that spawns anything else
  // answers a query nobody can re-run. Dependabot's reader once dropped `--limit 5` this way.
  const ghOnly = [
    'tag-runs-ended-well',
    'automation-alarms',
    'dependabot-not-stuck',
    'demo-shipped',
    'tutorials-run',
    'flake-hunt',
    'bench',
    'compat',
    'private-names-secret',
    'docs-site-origin',
    'stale-bot-issues',
  ] as const;
  test.each(ghOnly)('%s', async (row) => {
    const stub = stubRunner('[]');
    await defaultReaders('.', stub.runner)[row]();
    expect(stub.asked.map(commandLine).join('; ')).toBe(ROW_COMMANDS[row]);
  });

  // was: "the reader asks gh exactly what the row command says"
  test('next-sync compares next with the actual merge input from the completed run', async () => {
    const runs = [
      {
        databaseId: 42,
        conclusion: 'success',
        status: 'completed',
        headBranch: 'main',
        headSha: SHA,
      },
    ];
    const stub = stubRunner(
      JSON.stringify(runs),
      JSON.stringify({ jobs: [{ name: `next-sync evidence main=${SHA} blocked=none` }] }),
      '0\n',
    );
    expect(await defaultReaders('.', stub.runner)['next-sync']()).toEqual({
      runs,
      aheadBy: 0,
      mergeSha: SHA,
      blocked: 'none',
    });
    expect(stub.asked).toEqual([
      [
        'run',
        'list',
        '--workflow',
        'next-sync.yml',
        '--branch',
        'main',
        '--limit',
        '1',
        '--json',
        'databaseId,event,status,conclusion,headBranch,headSha,displayTitle,url,createdAt',
      ],
      ['run', 'view', '42', '--json', 'jobs'],
      ['api', `repos/{owner}/{repo}/compare/next...${SHA}`, '--jq', '.ahead_by'],
    ]);
    expect(NEXT_SYNC_COMMAND).toContain('<merge-sha>');
    expect(stub.asked.map(commandLine).join('; ')).toBe(
      NEXT_SYNC_COMMAND.replace('<merge-sha>', SHA).replace('<run-id>', '42'),
    );
    expect(ROW_COMMANDS['next-sync']).toBe(NEXT_SYNC_COMMAND);
  });

  test('argv boundaries survive: a spaced --search is quoted, and a different split differs', () => {
    const query = 'next-sync: main is not merged into next in:title';
    const oneArgv = ['issue', 'list', '--search', query];
    const splitArgv = ['issue', 'list', '--search', ...query.split(' ')];
    const oneArg = commandLine(oneArgv);
    const split = commandLine(splitArgv);
    expect(oneArg).toBe(`gh issue list --search '${query}'`);
    expect(oneArgv.join(' ')).toBe(splitArgv.join(' '));
    expect(oneArg).not.toBe(split);
    // A flat join loses the boundary and would render both as the same ambiguous line.
    expect(`gh ${['issue', 'list', '--search', query].join(' ')}`).not.toBe(oneArg);
    expect(commandLine(['api', 'repos/{owner}/{repo}/pages extra'])).not.toBe(
      commandLine(['api', 'repos/{owner}/{repo}/pages', 'extra']),
    );
  });
});

describe('unit · health-readers · the --json document in a child output', () => {
  // `run()` joins stderr into the output, and gh writes progress there: the document is then one
  // line among noise, and a parse over the whole join would call a present answer missing.
  test('the whole output, when it is one document', () => {
    expect(jsonDocument(' {"ok":true} \n')).toEqual({ ok: true });
  });

  test('else the LAST line that parses to an object or an array', () => {
    const output = ['{"ok":false}', 'Fetching runs…', '[1, 2]', '{broken', 'done'].join('\n');
    expect(jsonDocument(output)).toEqual([1, 2]);
  });

  test('a scalar line and noise alone are no document', () => {
    expect(jsonDocument('[ not json\nnull\nwarning: slow')).toBeUndefined();
    expect(jsonDocument('')).toBeUndefined();
  });
});
