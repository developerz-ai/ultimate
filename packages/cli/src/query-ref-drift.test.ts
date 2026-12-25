// A ref against the query it names, over real declarations: a wrong `live`, a wrong name, a query
// renamed under its refs, an entity the answer never carries and an input the schema refuses are
// each `X_QUERY_REF_DRIFT` naming the file:line to edit; a ref that agrees says nothing. On `main`
// each rides as a warning line, never a red step.

import { afterAll, describe, expect, test } from 'bun:test';
// why: Bun ships no `Bun.*` equivalent: `mkdtemp`/`rm` own a throwaway app root's lifetime.
import { mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive; Bun.write takes one already joined.
import { join } from 'node:path';
import { resetDeclaredTags } from '@ultimat3/cache';
import { paced } from '@ultimat3/core/test-pace';
import { entity, text, uuid } from '@ultimat3/entity';
import { allow } from '@ultimat3/policy';
import type { AnyQuery } from '@ultimat3/query';
import { from, query, t } from '@ultimat3/query';
import { readAppSources } from './app-boundaries';
import { queryRefFindings, queryRefWarnings } from './query-ref-drift';
import { queryRefUses } from './query-ref-scan';

/** The whole reference app is loaded: 1 s here, 6 s on a CI runner with four suites beside it. */
const APP_LOAD_MS = paced(60_000);

const posts = entity('ref_posts', { columns: { id: uuid().primaryKey(), title: text() } });

const input = t.object({ orgId: t.string, limit: t.number.default(20) });
const source = () =>
  from<{ id: string }>('ref_posts', async () => [])
    .orderBy('id')
    .limit(1);

/** What the app declares: one live read, one plain, one whose rows are the entity's. */
const DECLARED: readonly AnyQuery[] = [
  query({ input, policy: allow(), live: true, sql: source }).named('liveFeed'),
  query({ input, policy: allow(), sql: source }).named('orgPosts'),
  query({
    input,
    policy: allow(),
    rows: posts.$schema,
    sql: () => from<{ id: string; title: string }>('ref_posts', async () => []).limit(1),
  }).named('postRecord'),
];

const loaded = async () => ({ findings: [] });
const ISLAND = 'apps/web/app/feed/feed.island.tsx';

async function drift(
  call: string,
  declared: readonly AnyQuery[] = DECLARED,
  files: Readonly<Record<string, string>> = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'x-query-ref-'));
  try {
    await Bun.write(
      join(root, ISLAND),
      `import { useQuery } from '@ultimat3/realtime';\nimport { FEED } from './live';\n${call}\n`,
    );
    for (const [path, text] of Object.entries(files)) await Bun.write(join(root, path), text);
    return {
      findings: await queryRefFindings(root, loaded, () => declared),
      warnings: await queryRefWarnings(root, loaded, () => declared),
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe('queryRefFindings', () => {
  test('a ref that agrees with its declaration is no finding', async () => {
    for (const call of [
      "useQuery({ name: 'liveFeed', live: true }, { orgId });",
      "useQuery({ name: 'orgPosts' }, { orgId, limit: 5 });",
      "useQuery({ name: 'orgPosts', live: false }, { orgId });",
      "useQuery({ name: 'postRecord', entity: 'ref_posts' }, { orgId });",
      // One HTTP read of a live query, said out loud: `live: false` is the statement.
      "useQuery({ name: 'liveFeed', live: false }, { orgId }, { first: 20 });",
    ]) {
      expect((await drift(call)).findings).toEqual([]);
    }
  });

  test('live: true for a read that is not live names the line and the edit', async () => {
    const { findings } = await drift("useQuery({ name: 'orgPosts', live: true }, { orgId });");
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ code: 'X_QUERY_REF_DRIFT', at: ISLAND });
    expect(findings[0]?.cause).toStartWith(`${ISLAND}:3 `);
    expect(findings[0]?.cause).toContain('X_LIVE_QUERY_UNKNOWN');
    expect(findings[0]?.fix).toStartWith(`edit ${ISLAND}:3 — delete live: true`);
  });

  test('a live read whose ref omits live is one HTTP read nothing moves', async () => {
    const { findings } = await drift("useQuery({ name: 'liveFeed' }, { orgId });");
    expect(findings).toHaveLength(1);
    expect(findings[0]?.cause).toContain('one HTTP read');
    expect(findings[0]?.fix).toStartWith(`edit ${ISLAND}:3 — add live: true`);
  });

  test('a misspelt name offers the declared one', async () => {
    const { findings } = await drift("useQuery({ name: 'liveFed', live: true }, { orgId });");
    expect(findings).toHaveLength(1);
    expect(findings[0]?.cause).toContain('"liveFed"');
    expect(findings[0]?.fix).toBe(`edit ${ISLAND}:3 — write 'liveFeed' for 'liveFed'`);
  });

  test('a renamed query reports every ref still holding the old name, where it is written', async () => {
    const live = 'apps/web/app/feed/live.ts';
    const files = { [live]: "\nexport const FEED = 'liveFeed';\n" };
    const call = 'useQuery({ name: FEED, live: true }, { orgId });';
    expect((await drift(call, DECLARED, files)).findings).toEqual([]);

    const renamed = [
      query({ input, policy: allow(), live: true, sql: source }).named('homeTimeline'),
    ];
    const { findings } = await drift(call, renamed, files);
    expect(findings.map((finding) => finding.at)).toEqual([live]);
    expect(findings[0]?.cause).toStartWith(`${live}:2 `);
    expect(findings[0]?.fix).toBe(
      `x queries list --json   # then write the name it lists at ${live}:2`,
    );
  });

  test('an entity the answer never carries is reported; the right one is named', async () => {
    const wrong = await drift("useQuery({ name: 'postRecord', entity: 'posts' }, { orgId });");
    expect(wrong.findings.map((finding) => finding.fix)).toEqual([
      `edit ${ISLAND}:3 — write entity: 'ref_posts' for entity: 'posts'`,
    ]);
    const none = await drift("useQuery({ name: 'orgPosts', entity: 'ref_posts' }, { orgId });");
    expect(none.findings).toHaveLength(1);
    expect(none.findings[0]?.fix).toStartWith(`edit ${ISLAND}:3 — delete entity: 'ref_posts'`);
  });

  test('a stale input shape: a key the schema dropped, a required key never sent', async () => {
    const { findings } = await drift("useQuery({ name: 'orgPosts' }, { org: props.orgId });");
    expect(findings).toHaveLength(1);
    expect(findings[0]?.cause).toContain('org is not declared');
    expect(findings[0]?.cause).toContain('orgId is required');
    expect(findings[0]?.cause).toContain('X_INPUT_INVALID');
    expect(findings[0]?.fix).toContain('x queries show orgPosts --json');
  });

  test('one ref called twice is one finding; two stale inputs are two', async () => {
    const files = {
      'apps/web/app/feed/live.ts': "export const FEED = { name: 'orgPosts', live: true };",
    };
    const once = await drift(
      'useQuery(FEED, { orgId });\nuseQuery(FEED, { orgId });',
      DECLARED,
      files,
    );
    expect(once.findings).toHaveLength(1);
    const twice = await drift(
      "useQuery({ name: 'orgPosts' }, {});\nuseQuery({ name: 'orgPosts' }, {});",
    );
    expect(twice.findings).toHaveLength(2);
  });

  test('an app that did not load is the load finding, not this one', async () => {
    const root = await mkdtemp(join(tmpdir(), 'x-query-ref-'));
    try {
      await Bun.write(
        join(root, ISLAND),
        "import { useQuery } from '@ultimat3/realtime';\nuseQuery({ name: 'gone' }, 1);",
      );
      const broken = async () => ({
        findings: [{ code: 'X_APP_LOAD_FAILED', cause: 'a fixture', fix: 'nothing: a fixture' }],
      });
      expect(await queryRefFindings(root, broken, () => [])).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('queryRefWarnings', () => {
  test('one line per drift: the code, file:line and the fix', async () => {
    const { warnings } = await drift("useQuery({ name: 'liveFed', live: true }, { orgId });");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toStartWith(`X_QUERY_REF_DRIFT ${ISLAND}:3 `);
    expect(warnings[0]).toEndWith(`— fix: edit ${ISLAND}:3 — write 'liveFeed' for 'liveFed'`);
  });

  test('a ref that agrees warns about nothing', async () => {
    const { warnings } = await drift("useQuery({ name: 'orgPosts' }, { orgId });");
    expect(warnings).toEqual([]);
  });
});

describe('examples/dummy', () => {
  // Loading the app declares its tags for the whole process.
  afterAll(() => resetDeclaredTags());

  const DUMMY = join(import.meta.dir, '..', '..', '..', 'examples', 'dummy');

  test(
    'all three of its refs are read, and each agrees with what the app declares',
    async () => {
      const names = queryRefUses(await readAppSources(DUMMY)).map((use) => use.ref.name.value);
      expect([...new Set(names)].sort()).toEqual(['liveFeed', 'liveRunEvents', 'postRecord']);
      expect(await queryRefFindings(DUMMY)).toEqual([]);
    },
    APP_LOAD_MS,
  );
});
