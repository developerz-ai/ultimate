// Ranking is the whole product here: an agent asks one question and reads the top few answers.
// The failure cases are the ones that would waste that: matching everything, matching nothing a
// human would call relevant, and ordering that changes between runs.

import { beforeAll, describe, expect, test } from 'bun:test';
// why: Bun ships no path module; the eval reads this repository's own tree off disk.
import { join } from 'node:path';
import type { DocEntry } from './docs-scan';
import { scanInstalledDocs } from './docs-scan';
import { nearestTopics, searchDocs } from './docs-search';
import type { DocsEvalCase } from './docs-search-eval-set-fixture';
import {
  DOCS_EVAL_SET,
  EVAL_FLOOR,
  EVAL_TOP,
  isWanted,
  SIGN_IN_EVAL_SET,
} from './docs-search-eval-set-fixture';
import { stem, tokenize } from './docs-tokens';
import { scanWikiDocs } from './docs-wiki';

const entry = (over: Partial<DocEntry> & Pick<DocEntry, 'topic'>): DocEntry => ({
  package: '@ultimat3/jobs',
  version: '1.2.0',
  kind: 'module',
  title: '',
  text: '',
  symbols: [],
  source: `src/${over.topic.split('.').at(-1)}.ts`,
  ...over,
});

const corpus: readonly DocEntry[] = [
  entry({
    topic: 'jobs.retry',
    title: 'Retry policy: backoff, jitter, and the attempt ceiling.',
    text: 'Retry policy: backoff, jitter, and the attempt ceiling.',
    symbols: ['DEFAULT_RETRY', 'RetryPolicy', 'backoffDelayMs', 'nextRetry', 'retrySchedule'],
  }),
  entry({
    topic: 'jobs.job',
    title: 'Durable background work with an idempotency key.',
    text: 'Durable background work with an idempotency key.',
    symbols: ['job', 'JobDefinition', 'JobHandle'],
  }),
  entry({
    topic: 'money.money',
    package: '@ultimat3/money',
    title: 'Minor units only.',
    text: 'Never a float. Money is minor units plus a currency.',
    symbols: ['Money', 'add'],
  }),
  entry({
    topic: 'money.README#why-no-floats',
    package: '@ultimat3/money',
    kind: 'guide',
    title: 'Why no floats',
    text: 'Binary floating point cannot represent 0.10, so money is an integer of minor units.',
    source: 'README.md',
  }),
];

describe('unit · tokenize', () => {
  // `in` is a stop word, so `sign-in` was `sign`: a question about it met every page that signs
  // something, and the page that answers it was not among the first three.
  test('sign-in, sign in and log in are each one word, in a question and in a topic', () => {
    expect(tokenize('how do I add a sign-in page')).toEqual(['add', 'signin', 'page']);
    expect(tokenize('How do I Sign in')).toEqual(['signin']);
    expect(tokenize('wiki.Auth#a-sign-in-page')).toEqual(['wiki', 'auth', 'signin', 'page']);
    expect(tokenize('log in')).toEqual(['login']);
    for (const typed of ['Sign In', 'SIGN IN', 'Sign-In'])
      expect(tokenize(typed)).toEqual(['signin']);
    // Only as a pair: a design in a file and a token signed in a job keep their words.
    expect(tokenize('design in a file')).toEqual(['design', 'file']);
    expect(tokenize('sign a token in a job')).toEqual(['sign', 'token', 'job']);
  });

  test('a question of nothing but stopwords produces no tokens', () => {
    expect(tokenize('how does the what is a of')).toEqual([]);
  });

  test('call syntax and punctuation are not part of the word', () => {
    expect(tokenize('how does job() retry')).toEqual(['job', 'retry']);
  });

  test('camelCase and dotted topics split into their parts', () => {
    expect(tokenize('nextRetry')).toEqual(['next', 'retry', 'nextretry']);
    expect(tokenize('jobs.retry')).toEqual(['jobs', 'retry']);
  });
  test('a digit run is its own word, so a version number reaches the topic that carries it', () => {
    expect(tokenize('28x--2900-entry')).toEqual(['28', '28x', '2900', 'entry']);
    expect(tokenize('s3')).toEqual(['s3']);
  });

  test('stem takes one suffix off and never cuts a word below three characters', () => {
    expect(stem('upgrading')).toBe(stem('upgrade'));
    expect(stem('jobs')).toBe('job');
    expect(stem('uses')).toBe('uses');
    expect(stem('test')).toBe('test');
  });
});

describe('unit · searchDocs', () => {
  test('a query matching nothing returns nothing, never the whole corpus', () => {
    expect(searchDocs(corpus, 'kubernetes ingress annotations')).toEqual([]);
  });

  test('a query of only stopwords returns nothing', () => {
    expect(searchDocs(corpus, 'how does the')).toEqual([]);
  });

  // The regression this floor exists for: one incidental word out of five used to answer.
  test('an entry that merely mentions one word of a long question is not an answer', () => {
    expect(searchDocs(corpus, 'kubernetes ingress annotation rewrite retry')).toEqual([]);
  });

  test('the floor scales with the question — a short query still answers on one word', () => {
    expect(searchDocs(corpus, 'retry').length).toBeGreaterThan(0);
  });

  // The acceptance test from the brief, at the ranking layer.
  test('"how does job() retry" ranks the jobs package first', () => {
    const hits = searchDocs(corpus, 'how does job() retry');
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]?.entry.package).toBe('@ultimat3/jobs');
    expect(
      hits
        .slice(0, 2)
        .map((hit) => hit.entry.topic)
        .sort(),
    ).toEqual(['jobs.job', 'jobs.retry']);
    expect(hits[0]?.matched.length).toBeGreaterThan(0);
  });

  test('an exact symbol name outranks a prose mention of the same word', () => {
    const hits = searchDocs(corpus, 'nextRetry');
    expect(hits[0]?.entry.topic).toBe('jobs.retry');
    expect(hits[0]?.matched).toContain('nextRetry');
  });

  test('a conceptual question reaches human prose no symbol name carries', () => {
    const hits = searchDocs(corpus, 'why is money never a float');
    expect(hits[0]?.entry.source).toBe('README.md');
  });

  test('a package name alone scopes the answer to that package', () => {
    const hits = searchDocs(corpus, 'money');
    expect(hits.every((hit) => hit.entry.package === '@ultimat3/money')).toBe(true);
  });

  test('ordering does not depend on the order the corpus was scanned in', () => {
    const once = searchDocs(corpus, 'retry job');
    const twice = searchDocs([...corpus].reverse(), 'retry job');
    expect(once.length).toBeGreaterThan(1);
    expect(once.map((hit) => hit.entry.topic)).toEqual(twice.map((hit) => hit.entry.topic));
  });

  test('an exact score tie breaks on topic, not on scan order', () => {
    const tied: readonly DocEntry[] = [
      entry({ topic: 'b.cache', symbols: ['cache'] }),
      entry({ topic: 'a.cache', symbols: ['cache'] }),
    ];
    expect(searchDocs(tied, 'cache').map((hit) => hit.entry.topic)).toEqual(['a.cache', 'b.cache']);
    expect(searchDocs([...tied].reverse(), 'cache').map((hit) => hit.entry.topic)).toEqual([
      'a.cache',
      'b.cache',
    ]);
  });

  /**
   * ...and on CODE UNITS, never `localeCompare`, which answers from the runtime's ICU default and
   * collation version: `'a.Cache'.localeCompare('a.cache')` is `1` while `'a.Cache' < 'a.cache'`
   * is `true`, so one corpus ranked two ways on two machines — and this file's header states the
   * order is a function of its input alone. Same rule `@ultimat3/jobs`' `job.ts` states.
   */
  test('and on code units, so the same corpus ranks alike under any ICU', () => {
    const cased: readonly DocEntry[] = [
      entry({ topic: 'a.cache', symbols: ['cache'] }),
      entry({ topic: 'a.Cache', symbols: ['cache'] }),
    ];
    expect(searchDocs(cased, 'cache').map((hit) => hit.entry.topic)).toEqual([
      'a.Cache',
      'a.cache',
    ]);
  });

  test('a query below the coverage floor still gets the topics it half-matched', () => {
    expect(nearestTopics(corpus, 'kubernetes ingress annotation rewrite retry')).toEqual([
      'jobs.retry',
    ]);
  });

  test('a query related to nothing suggests nothing, rather than five random topics', () => {
    expect(nearestTopics(corpus, 'kubernetes ingress annotations')).toEqual([]);
  });

  // `upgrade` against the heading `Upgrading`, `jobs` against the `job` module: the measured
  // misses an exact-token compare could not answer.
  test('a word reaches a name and a heading that carry its stem', () => {
    const upgrading = entry({
      topic: 'wiki.Upgrading#28x--2900-entry-by-entry',
      package: '@ultimat3/cli',
      kind: 'guide',
      title: '28.x → 29.0.0, entry by entry',
    });
    expect(searchDocs([upgrading], 'upgrade 28')[0]?.entry.topic).toBe(upgrading.topic);
  });

  test('at an equal score the guide outranks the source header', () => {
    const tied: readonly DocEntry[] = [
      entry({ topic: 'a.drain', title: 'drain' }),
      entry({ topic: 'z.README#drain', kind: 'guide', title: 'drain' }),
    ];
    expect(searchDocs(tied, 'drain').map((hit) => hit.entry.topic)).toEqual([
      'z.README#drain',
      'a.drain',
    ]);
  });

  test('limit caps the result set without changing what wins', () => {
    const all = searchDocs(corpus, 'retry job');
    expect(all.length).toBeGreaterThan(1);
    const capped = searchDocs(corpus, 'retry job', 1);
    expect(capped.length).toBe(1);
    expect(capped[0]?.entry.topic).toBe(all[0]?.entry.topic);
  });
});

// `nearestTopics` is the consolation path — what an agent reads when its question matched
// nothing. Its ranking had never been exercised with more than one candidate, so the comparator
// that decides which suggestion comes first ran zero times.
describe('unit · nearestTopics ranking', () => {
  test('a topic matching more of the question outranks one matching less', () => {
    // `jobs.retry` contains both words, `jobs.job` only one.
    expect(nearestTopics(corpus, 'retry job')).toEqual(['jobs.retry', 'jobs.job']);
  });

  test('an equal score breaks on the topic name, not on scan order', () => {
    const tied: readonly DocEntry[] = [
      entry({ topic: 'b.retry' }),
      entry({ topic: 'a.retry' }),
      entry({ topic: 'c.retry' }),
    ];
    expect(nearestTopics(tied, 'retry')).toEqual(['a.retry', 'b.retry', 'c.retry']);
    expect(nearestTopics([...tied].reverse(), 'retry')).toEqual(['a.retry', 'b.retry', 'c.retry']);
  });

  test('a prefix match is worth strictly less than the whole word', () => {
    // `retries` is not a substring of `a.retry`, but its first four characters are — worth 1,
    // where `z.retries` carries the whole token and is worth 2. The topics are lettered so that
    // a prefix scoring the SAME as a whole word would flip the order via the alphabetical
    // tie-break rather than leaving it alone.
    const entries: readonly DocEntry[] = [
      entry({ topic: 'a.retry' }),
      entry({ topic: 'z.retries' }),
    ];
    expect(nearestTopics(entries, 'retries')).toEqual(['z.retries', 'a.retry']);
    // And a prefix match is still a match — the half-relevant topic is offered, not dropped.
    expect(nearestTopics([entry({ topic: 'jobs.retry' })], 'retries')).toEqual(['jobs.retry']);
    // A word sharing nothing with the topic earns nothing.
    expect(nearestTopics([entry({ topic: 'jobs.retry' })], 'kubernetes')).toEqual([]);
  });

  /**
   * The tie-break is CODE UNITS, never `localeCompare`. This file's header states the order is a
   * function of the input alone, and `localeCompare` with no locale argument answers from the
   * runtime's ICU default and collation version: `'a.Retry'.localeCompare('a.retry')` is `1` and
   * `'a.Retry' < 'a.retry'` is `true`, so one corpus ranked two ways on two machines — and
   * `x docs search` is what an agent quotes back. Same rule `@ultimat3/jobs`' `job.ts` states.
   */
  test('a tie breaks on code units, so two ICU builds rank one corpus alike', () => {
    const cased: readonly DocEntry[] = [entry({ topic: 'a.retry' }), entry({ topic: 'a.Retry' })];
    expect(nearestTopics(cased, 'retry')).toEqual(['a.Retry', 'a.retry']);
  });

  test('one topic is suggested once, however many entries carry it', () => {
    const duplicated: readonly DocEntry[] = [
      entry({ topic: 'jobs.retry', source: 'src/a.ts' }),
      entry({ topic: 'jobs.retry', source: 'src/b.ts' }),
    ];
    expect(nearestTopics(duplicated, 'retry')).toEqual(['jobs.retry']);
  });

  test('limit caps the suggestions from the top, not from the middle', () => {
    const many: readonly DocEntry[] = ['a', 'b', 'c', 'd', 'e', 'f'].map((letter) =>
      entry({ topic: `${letter}.retry` }),
    );
    expect(nearestTopics(many, 'retry')).toHaveLength(5);
    expect(nearestTopics(many, 'retry', 2)).toEqual(['a.retry', 'b.retry']);
  });
});

describe('unit · searchDocs · a question that is a command line', () => {
  // Both name sign-in in the topic, and `x` and `g` are too short to rank by: a tie, which the
  // alphabet broke for the page that never says the command.
  const pages = [
    entry({
      topic: 'auth.README#oidc-sign-in',
      title: 'OIDC sign-in',
      kind: 'guide',
      text: 'wires an issuer',
    }),
    entry({
      topic: 'wiki.Auth#a-sign-in-page',
      title: 'A sign-in page',
      kind: 'guide',
      text: 'run x g sign-in --password',
    }),
  ];
  const first = (query: string): string | undefined => searchDocs(pages, query)[0]?.entry.topic;

  test('the page that says to run it comes first, however the command is typed', () => {
    for (const query of ['x g sign-in', 'bunx x g sign-in', 'x  g  sign-in --password']) {
      expect(first(query)).toBe('wiki.Auth#a-sign-in-page');
    }
  });

  const page = (topic: string, text: string): DocEntry =>
    entry({ topic, title: 'Notes', kind: 'guide', text });
  /** The best of two pages whose words score alike; the wrong one is first in the alphabet. */
  const better = (query: string, wrong: string, right: string): string | undefined =>
    searchDocs([page('wiki.A', wrong), page('wiki.B', right)], query)[0]?.entry.text;

  test('a command of any length is looked for whole, then less its last words', () => {
    const says = 'run x g route offline, then open it';
    const apart = 'an offline route and what x g writes';
    expect(better('x g route offline', apart, says)).toBe(says);
    // The page that gives the command itself, where none gives this argument.
    const form = 'x g route <path> writes a page, offline too';
    expect(better('bunx x g route offline --json', apart, form)).toBe(form);
    expect(better('x g route offline', form, says)).toBe(says);
  });

  test('a path is an argument, and the command ends before it', () => {
    const says = 'run x g route <path>, then open it';
    for (const path of ['/offline', 'casos/[id]/notificar']) {
      expect(better(`x g route ${path}`, `a route of ours, ${path}`, says)).toBe(says);
    }
    // One in a sentence makes no command of it: these words owe half of themselves.
    const dev = page('wiki.A', 'x dev opens a port');
    expect(searchDocs([dev], 'x dev does not find my page at /offline')).toEqual([]);
  });

  test('its words end where they end, and wrap where the prose wraps', () => {
    const says = 'then run x db\n  seed: it is safe to repeat';
    for (const other of [
      'x db seeder is a db seed of ours',
      'x db seed-all is a db seed of ours',
      'the max db seed is a db seed of ours',
    ]) {
      expect(better('x db seed', other, says)).toBe(says);
    }
  });

  // The command is what is asked; a flag, or the name an app gives a thing, only ranks.
  test('a page that says the command is offered, whatever follows it in the question', () => {
    for (const [query, says] of [
      ['x db seed --json --force --verbose --dry-run', 'run x db seed'],
      ['x g sign-in --json --dry-run', 'run x g sign-in'],
      ['x g resource post title:text body:text state:enum --json', 'run x g resource post'],
      ['x g --json', 'x g writes what you name'],
      // A thing may be called `my`: it is no word of the command, and no sentence before a flag.
      ['x g route my --json --force --verbose', 'x g route <path>'],
      ['x g route my', 'x g route <path>'],
    ] as const) {
      expect(searchDocs([page('wiki.A', says)], query)).toHaveLength(1);
    }
    // By the command, and not by the one word of it that any page may hold.
    const says = 'x g route <path>';
    expect(better('x g route my --json', 'a route of ours', says)).toBe(says);
  });

  // `x` and `g` are no words to rank by, and the command is there all the same.
  test('a command of one letter finds the pages that say it, and no other', () => {
    const pages = [page('wiki.A', 'an x and a g'), page('wiki.B', 'run x g')];
    const hits = searchDocs(pages, 'x g');
    expect(hits.map(({ entry: hit, matched }) => [hit.topic, matched])).toEqual([
      ['wiki.B', ['x g']],
    ]);
    expect(searchDocs(pages, 'x')).toEqual([]);
  });

  test('a heading says it as well as the prose under it does', () => {
    const titled = { ...page('wiki.B', 'writes what you name'), title: 'Generators:  `x  g`' };
    expect(searchDocs([page('wiki.A', 'an x and a g'), titled], 'x g')).toMatchObject([
      { entry: { topic: 'wiki.B' }, matched: ['x g'] },
    ]);
  });

  test('and one that shares its flags alone is not', () => {
    const flags = page('wiki.A', 'every command takes json, force and verbose');
    expect(searchDocs([flags], 'x db seed --json --force --verbose')).toEqual([]);
    expect(searchDocs([flags], 'x g --json')).toEqual([]);
    // Nor by what a flag is another name of: `paginate` is `keyset`'s task.
    const keyset = entry({ topic: 'query.keyset', symbols: ['keyset'] });
    expect(searchDocs([keyset], 'paginate')).toHaveLength(1);
    expect(searchDocs([keyset], 'x db seed --paginate')).toEqual([]);
  });

  // An expression per word was built, each as long as the question.
  test('its first words are looked for, however many follow', () => {
    const query = `x db seed${' again'.repeat(2_000)}`;
    const pages = [
      page('wiki.A', 'x db seed again'),
      page('wiki.B', 'x db seed again again again again'),
    ];
    const hits = searchDocs(pages, query);
    expect(hits).toHaveLength(2);
    expect(hits[1]?.score).toBe(hits[0]?.score ?? 0);
  });

  test('a sentence that opens with x is no command: it ranks by its words, and owes half of them', () => {
    const query = 'x is what in a sign-in';
    expect(better(query, 'a sign-in of ours', query)).toBe('a sign-in of ours');
    const dev = page('wiki.A', 'x dev does not open a port');
    expect(searchDocs([dev], 'x dev does not find my module in time')).toEqual([]);
  });
});

// The regression set, scored over the real tree this repository ships: every package's README,
// CLAUDE.md and source headers, plus the wiki the CLI tarball carries. The floor is the promise
// `x docs` makes to an agent with a task and no filename; a ranking change that drops a question
// out of the top three shows up here as the one question it lost.
describe('eval · the task questions an adopter asked', () => {
  let entries: readonly DocEntry[] = [];
  beforeAll(async () => {
    const root = join(import.meta.dir, '..', '..', '..');
    entries = [
      ...(await scanInstalledDocs(join(root, 'packages'))),
      ...(await scanWikiDocs(join(root, 'wiki'), { package: '@ultimat3/cli', version: '0.0.0' })),
    ];
  });
  const lands = ({ question, wanted }: DocsEvalCase): boolean =>
    searchDocs(entries, question, EVAL_TOP).some((hit) => isWanted(hit.entry.topic, wanted));

  test(`at least ${EVAL_FLOOR} of ${DOCS_EVAL_SET.length} land the right package in the top ${EVAL_TOP}`, () => {
    const missed = DOCS_EVAL_SET.filter((asked) => !lands(asked)).map(({ question }) => question);
    // The missed questions ARE the failure message: a bare count says the ranker regressed and
    // not on what.
    const allowed = DOCS_EVAL_SET.length - EVAL_FLOOR;
    expect(missed.length <= allowed ? [] : missed).toEqual([]);
  });

  // No floor: each of them was a new app's first question, and one lost would hide behind the rest.
  test.each(SIGN_IN_EVAL_SET.map((asked) => [asked.question, asked] as const))(
    '"%s" lands its page',
    (_question, asked) => {
      expect(lands(asked)).toBe(true);
    },
  );

  test('isWanted takes a topic under a prefix, never one that merely shares its letters', () => {
    expect(isWanted('mail.mail', ['mail'])).toBe(true);
    expect(isWanted('wiki.Upgrading#28x--2900-entry-by-entry', ['wiki.Upgrading'])).toBe(true);
    expect(isWanted('wiki.Upgrading', ['wiki.Upgrading'])).toBe(true);
    expect(isWanted('mailer.send', ['mail'])).toBe(false);
  });
});
