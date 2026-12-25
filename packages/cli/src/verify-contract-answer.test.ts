// What `contract-diff` says of an answer that moved around its schema, through real git and the
// manifest the CLI projects from the registry. A read's flip was never refused, so 33.x prints it;
// an upgrade alone prints nothing, and leaves the committed file as it is.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
// why: Bun ships no path joiner.
import { join } from 'node:path';
import { action, resetActions } from '@ultimat3/action';
import { registerAction } from '@ultimat3/action/loader';
import { clearRegistry as clearEntities, entity, text, uuid } from '@ultimat3/entity';
import type { Manifest } from '@ultimat3/manifest';
import { buildManifest, frameworkSources, MANIFEST_FILENAME } from '@ultimat3/manifest';
import { allow } from '@ultimat3/policy';
import { from, query, resetQueries } from '@ultimat3/query';
import { registerQuery } from '@ultimat3/query/loader';
import { type AnySchema, type StandardSchemaV1, t } from '@ultimat3/schema';
import type { TempTree } from '@ultimat3/testing';
import { tempTree } from '@ultimat3/testing';
import { writeAppManifest } from './app-manifest';
import { git } from './cmd-upgrade-fixture';
import { exec } from './exec';
import { manifestStaleness } from './manifest-staleness';
import { render } from './output';
import { contractDiffOutcome } from './verify-contract-diff';

let tree: TempTree;
let posts: ReturnType<typeof declared>;
const declared = () =>
  entity('contract_answer_posts', { columns: { id: uuid().primaryKey(), title: text() } });
const clear = (): void => {
  resetActions();
  resetQueries();
  clearEntities();
};
beforeEach(() => {
  clear();
  posts = declared();
  tree = tempTree('x-contract-answer-');
});
afterEach(async () => {
  clear();
  await tree.dispose();
});

type Row = StandardSchemaV1<unknown, { id: string }>;
const built = (rows: Row, output: AnySchema): Manifest => {
  resetActions();
  resetQueries();
  const [input, policy] = [t.object({}), allow('any')];
  registerAction('send', action({ input, output, policy, handle: () => ({}) }));
  registerQuery(
    'feed',
    query({
      input,
      rows,
      policy,
      sql: () => from<{ id: string }>('contract_answer_posts', []).orderBy('id'),
    }),
  );
  return buildManifest(frameworkSources({ app: { name: 'fixture', version: '1.0.0' } }));
};

/** As 33.2.0 wrote it: none of the facts of an answer, and the id that body hashes to. */
const as332 = ({ buildId: _id, ...body }: Manifest): Manifest =>
  buildManifest({
    ...body,
    actions: body.actions.map(({ records: _records, ...fact }) => fact),
    queries: body.queries.map(({ records: _records, ...fact }) => fact),
  });

const committed = async (manifest: Manifest): Promise<string> => {
  const dir = tree.path;
  await git(dir, 'init', '-q');
  await writeAppManifest(dir, manifest);
  await git(dir, 'add', '-A');
  await git(dir, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base');
  return dir;
};

const plain = t.object({ id: t.uuid });

describe('contract-diff · the shape of an answer', () => {
  test('a read whose rows become records is green, and warned of', async () => {
    const dir = await committed(built(plain, plain));
    const outcome = await contractDiffOutcome(dir, exec, built(posts.$schema, plain));
    expect(outcome.ok).toBe(true);
    // A finding and no warning: a green step's warnings are a number on the terminal and in CI.
    expect(outcome.warnings).toBeUndefined();
    expect(outcome.findings).toEqual([
      {
        code: 'X_MANIFEST_BREAKING',
        cause:
          '1 change(s) that @ultimat3 33.x lets pass and 34.0.0 refuses: queries.feed.rows: the HTTP body is { data, records } now, where it was the answer itself: an entity row is in it',
        fix: "edit package.json: raise the major of your app's own version, then x manifest, if a deployed client reads this; or take the change back",
        docs: 'https://ultimate.developerz.ai/errors/X_MANIFEST_BREAKING/',
        at: 'x.manifest.json',
        meta: {
          changes: [
            {
              path: 'queries.feed.rows',
              detail:
                'the HTTP body is { data, records } now, where it was the answer itself: an entity row is in it',
            },
          ],
        },
      },
    ]);
  });

  test('printed, a green run says it whole', async () => {
    const dir = await committed(built(plain, plain));
    const outcome = await contractDiffOutcome(dir, exec, built(posts.$schema, plain));
    const steps = [{ name: 'contract-diff', skipped: false, durationMs: 1, ...outcome }];
    const text = render({ ok: true, command: 'verify', summary: 'all green', steps }, false);
    expect(text).toContain('34.0.0 refuses: queries.feed.rows');
    expect(text).toContain("fix:   edit package.json: raise the major of your app's own version");
  });

  test('an action whose output gains an entity row is red', async () => {
    const dir = await committed(built(plain, plain));
    const after = built(plain, t.object({ id: t.uuid, post: posts.$schema }));
    const outcome = await contractDiffOutcome(dir, exec, after);
    expect(outcome.ok).toBe(false);
    expect(outcome.findings[0]?.cause).toContain(
      'actions.send.output: the HTTP body is { data, records } now',
    );
  });

  test('`meta.changes` is every break by its member, which the cause counts past the first', async () => {
    const before = t.object({ id: t.uuid, title: t.string, slug: t.string });
    const dir = await committed(built(plain, before));
    const outcome = await contractDiffOutcome(dir, exec, built(plain, plain));
    expect(outcome.findings[0]?.cause).toEndWith('member removed (+1 more)');
    expect(outcome.findings[0]?.meta).toEqual({
      changes: [
        { path: 'actions.send.output.slug', detail: 'member removed' },
        { path: 'actions.send.output.title', detail: 'member removed' },
      ],
    });
  });

  test.each([
    [10, ''],
    [11, ' (+1 more)'],
  ])(
    '%i changes that wait: ten are told, the rest counted, and `meta.changes` holds each',
    async (count, rest) => {
      const members = Array.from({ length: count }, (_, at) => `m${at}`);
      const row = (of: AnySchema): Row =>
        t.object({ id: t.uuid, ...Object.fromEntries(members.map((name) => [name, of])) });
      const dir = await committed(built(row(t.string), plain));
      const outcome = await contractDiffOutcome(dir, exec, built(row(t.date), plain));
      expect(outcome.ok).toBe(true);
      const [finding] = outcome.findings;
      expect(finding?.cause).toStartWith(`${count} change(s)`);
      expect(finding?.cause.split('; ')).toHaveLength(10);
      expect(finding?.cause).toEndWith(`type string -> date-time${rest}`);
      const detail = 'type string -> date-time';
      const changes = members.sort().map((name) => ({ path: `queries.feed.rows.${name}`, detail }));
      expect(finding?.meta).toEqual({ changes });
    },
  );

  test('an upgrade alone: the file 33.2.0 wrote is neither stale nor warned of', async () => {
    const now = built(posts.$schema, posts.$schema);
    const before = as332(now);
    expect(before.buildId).not.toBe(now.buildId);
    const dir = await committed(before);
    const outcome = await contractDiffOutcome(dir, exec, now);
    expect([outcome.ok, outcome.warnings, outcome.findings]).toEqual([true, undefined, []]);
    const path = join(dir, MANIFEST_FILENAME);
    expect(await Bun.file(path).exists()).toBe(true);
    const stale = await manifestStaleness(dir, now);
    expect(stale.filter((one) => one.code === 'X_MANIFEST_DRIFT')).toEqual([]);
  });
});
