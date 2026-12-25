// Which spelling reaches which generator. Every refusal here is a `fix:` an agent pastes into a
// shell, so the assertions are on the exact line — `x g route <name>` is a redirect, not a
// command, and that is the bug these three readers exist to keep out.

import { describe, expect, test } from 'bun:test';
import {
  assertLiveSupported,
  assertSurfaceSupported,
  GENERATORS,
  readKind,
  readName,
  readPermission,
  readSurface,
} from './generate-kinds';
import { thrownBy } from './thrown-by-fixture';

describe('readKind', () => {
  test('every declared generator resolves to itself', () => {
    expect(GENERATORS.length).toBeGreaterThan(0);
    for (const kind of GENERATORS) expect(readKind(kind)).toBe(kind);
  });

  test('an unknown kind names the known ones and suggests a real invocation', () => {
    const thrown = thrownBy(() => readKind('resourse'));
    expect(thrown.code).toBe('X_CLI_UNKNOWN_COMMAND');
    expect(thrown.cause).toContain('"x g resourse" is not a command');
    for (const kind of GENERATORS) expect(thrown.cause).toContain(kind);
    expect(thrown.fix).toBe('x g resource invoice');
  });

  test.each([
    ['page', { name: 'about' }, 'x g route about'],
    ['model', { name: 'invoice' }, 'x g entity invoice'],
    ['api', { name: 'publish', feature: 'post' }, 'x g action publish --feature post'],
    ['cron', {}, 'x g cron-job'],
  ])('another tool’s word, %s, reaches the generator that writes it', (raw, typed, fix) => {
    expect(thrownBy(() => readKind(raw, typed)).fix).toStartWith(fix);
  });

  test('a mail is written by hand: the refusal says so and opens its page', () => {
    const thrown = thrownBy(() => readKind('mail', { name: 'reminder', feature: 'post' }));
    expect(thrown.cause).toContain('a mail has no generator');
    expect(thrown.fix).toBe('x docs mail.mail');
  });

  // A factory with no generator is a decision on the record (`generate-factories.ts`): asked for by
  // name, the refusal says it, rather than reading as a typo of some generator.
  test('a factory no generator writes is refused with the reason it has none', () => {
    for (const raw of ['llm', 'agent-job', 'agentJob', 'rollup']) {
      const thrown = thrownBy(() => readKind(raw));
      expect([raw, thrown.code]).toEqual([raw, 'X_CLI_UNKNOWN_COMMAND']);
      expect(thrown.cause).toContain('has no generator: ');
    }
    expect(thrownBy(() => readKind('llm')).cause).toContain('registerModel');
    expect(thrownBy(() => readKind('resourse')).cause).not.toContain('has no generator');
  });

  /**
   * The fix used to be the literal `x g resource`, for every typo of every generator: `x g rout x`
   * — one edit from `route` — answered with the WRONG PRIMITIVE, and answered with a command that
   * refuses in turn, because `x g resource` carries no `<name>`. `nearestName` is what the
   * top-level dispatcher already does with a mistyped command.
   */
  test('a near-miss leads with the generator it is near, and a runnable name', () => {
    for (const [raw, fix] of [
      ['rout', 'x g route posts'],
      ['jobb', 'x g job send-digest'],
      ['policies', 'x g policy post'],
      ['admin:pages', 'x g admin:page ops'],
    ] as const) {
      expect([raw, thrownBy(() => readKind(raw)).fix]).toEqual([raw, fix]);
    }
  });

  /**
   * `--permission` is spliced into the emitted page three times — the `permissions:` array, a
   * `definePermissions()` call and a `PermissionRegistry` augmentation — and
   * `@ultimat3/policy`'s `Permission` is `${string}:${string}`. A value without a colon was
   * accepted and written, so the failure arrived as a TS2345 in a file the caller had not written.
   */
  test('a --permission that is not a <resource>:<verb> is refused before anything is written', () => {
    const malformed = [
      'ops',
      'ops:',
      ':read',
      'ops read',
      "ops:'read",
      'ops::read',
      'a:b:',
      '*:read',
    ];
    for (const raw of malformed) {
      const thrown = thrownBy(() => readPermission(raw, 'admin:page'));
      expect([raw, thrown.code]).toEqual([raw, 'X_CLI_BAD_FLAG']);
      expect(thrown.fix).toBe('x g admin:page ops --permission ops:read');
    }
  });

  test('the shapes an app really declares are accepted, and absence is not a value', () => {
    for (const raw of ['ops:read', 'ledger:reconcile', 'admin:*', 'billing.eu:read']) {
      expect(readPermission(raw, 'admin:page')).toBe(raw);
    }
    // Namespaced, as a staff console declares them: `Permission` is `${string}:${string}` and
    // `definePermissions()` takes any such name, so `admin:<area>:<verb>` is one the runtime
    // accepts — and one this refused, so the page was generated under a name the app did not use.
    for (const raw of ['admin:blog:write', 'admin:incident:write', 'admin:ops:test-error']) {
      expect(readPermission(raw, 'admin:page')).toBe(raw);
    }
    expect(readPermission(undefined, 'admin:page')).toBeUndefined();
  });

  // `x g acton foo` answered `x g action publish-post --feature post`: in a scaffold with a `post`
  // slice, pasting that writes an action nobody asked for. The name the caller typed is the lead.
  test('a near-miss keeps the name and the slice the caller typed', () => {
    expect(thrownBy(() => readKind('acton', { name: 'foo' })).fix).toBe('x g action foo');
    expect(thrownBy(() => readKind('acton', { name: 'foo', feature: 'ticket' })).fix).toBe(
      'x g action foo --feature ticket',
    );
    expect(thrownBy(() => readKind('rout', { name: 'tickets' })).fix).toBe('x g route tickets');
    // A name that would not paste as one word keeps the generator's own runnable example.
    expect(thrownBy(() => readKind('rout', { name: 'a b' })).fix).toBe('x g route posts');
    expect(thrownBy(() => readKind('acton', { name: 'foo', feature: '../x' })).fix).toBe(
      'x g action foo',
    );
  });

  test('a word near nothing gets the page, never an invented lead', () => {
    expect(thrownBy(() => readKind('zzzzzzzzzz')).fix).toBe('x help g');
  });

  // `x g --json` answered `X_CLI_UNKNOWN_COMMAND: "x g" is not a command`, which is FALSE: `g` is
  // in `x help`, the parser reaches it, and `x g route foo` runs. What was missing is the
  // generator, and `readName`'s own doc block one function down makes exactly this argument about
  // the missing `<name>`. The refusal now says which word is missing and lists the ones that fit.
  test('no kind at all is a missing subcommand, never "x g is not a command"', () => {
    const thrown = thrownBy(() => readKind(undefined));
    expect(thrown.code).toBe('X_CLI_BAD_FLAG');
    expect(thrown.cause).toContain('"x g" takes a subcommand and got none');
    expect(thrown.cause).not.toContain('is not a command');
    expect(thrown.cause).not.toContain('undefined');
    for (const kind of GENERATORS) expect(thrown.cause).toContain(kind);
    // `x help g`, and not an invented lead: which of thirteen was meant is exactly what the caller
    // did not say — the same reason `x db` and `x mcp` answer with help rather than a default.
    expect(thrown.fix).toBe('x help g');
  });

  // The other half, and the one that must not move: a WORD that is not a generator is still an
  // unknown command form, because the caller did name something and it does not exist.
  test('a word that is no generator is still X_CLI_UNKNOWN_COMMAND', () => {
    expect(thrownBy(() => readKind('zzzzzzzzzz')).code).toBe('X_CLI_UNKNOWN_COMMAND');
    expect(thrownBy(() => readKind('')).code).toBe('X_CLI_UNKNOWN_COMMAND');
  });
});

describe('readSurface', () => {
  test('absent means app, and both surfaces spell to themselves', () => {
    expect(readSurface(undefined, 'route', 'pricing')).toBe('app');
    expect(readSurface('app', 'route', 'pricing')).toBe('app');
    expect(readSurface('site', 'route', 'pricing')).toBe('site');
  });

  test('a typo is refused rather than falling through to app', () => {
    for (const raw of ['Site', 'pages', 'api', '']) {
      const thrown = thrownBy(() => readSurface(raw, 'route', 'pricing'));
      expect([raw, thrown.code]).toEqual([raw, 'X_CLI_BAD_FLAG']);
      expect([raw, thrown.cause]).toEqual([
        raw,
        `--surface on "x g": "${raw}" is not a surface (site, app)`,
      ]);
      // The kind and the name the caller typed, so the fix is a command and not a template.
      expect([raw, thrown.fix]).toEqual([raw, 'x g route pricing --surface app']);
    }
  });
});

describe('assertSurfaceSupported', () => {
  test('a resource on site/ is refused with the two commands that do what was meant', () => {
    const thrown = thrownBy(() => {
      assertSurfaceSupported('resource', 'site', 'pricing');
    });
    expect(thrown.code).toBe('X_CLI_BAD_FLAG');
    expect(thrown.fix).toBe('x g resource pricing && x g route pricing --surface site');
    // The caller's own name, never the `<name>` placeholder a shell would read as a redirect.
    expect(thrown.fix).not.toContain('<name>');
  });

  test('every other combination is allowed', () => {
    expect(() => {
      assertSurfaceSupported('resource', 'app', 'pricing');
    }).not.toThrow();
    expect(() => {
      assertSurfaceSupported('route', 'site', 'pricing');
    }).not.toThrow();
  });
});

describe('assertLiveSupported', () => {
  test('--live on a resource is refused, naming the query generator that does subscribe', () => {
    const thrown = thrownBy(() => {
      assertLiveSupported('resource', true, 'post');
    });
    expect(thrown.code).toBe('X_CLI_BAD_FLAG');
    expect(thrown.fix).toBe(
      'x g resource post   # with the columns typed, less --live; a second live read, once it is there: x g query post-feed --feature post --live',
    );
  });

  test('--live on any other non-query generator is refused too', () => {
    expect(thrownBy(() => assertLiveSupported('route', true, 'post')).code).toBe('X_CLI_BAD_FLAG');
  });

  test('a query may be live, and no generator is refused without the flag', () => {
    expect(() => {
      assertLiveSupported('query', true, 'post');
    }).not.toThrow();
    expect(() => {
      assertLiveSupported('resource', false, 'post');
    }).not.toThrow();
  });
});

// `x g query "posts' + process.exit(7) + '"` passed every screen — the identifier check reads
// `camel(raw)`, which drops the quote — and the RAW name was spliced into a string literal in a
// module the app imports at boot. A name is letters, digits, space, `_` and `-`; nothing else.
describe('readName refuses a character no derived spelling keeps', () => {
  test.each([
    "posts' + process.exit(7) + '",
    'posts"',
    'posts`$' + '{x}`',
    'posts\nimport',
    'post;drop',
    'post.title',
    'post\tx',
  ])('%p is X_CLI_BAD_FLAG with a name that works in the fix', (raw) => {
    const thrown = thrownBy(() => readName(raw, 'query'));
    expect(thrown.code).toBe('X_CLI_BAD_FLAG');
    expect(thrown.fix).toMatch(/^x g query [a-z0-9-]+$/);
  });

  test.each(['posts', 'BlogPost', 'blog-post', 'blog_post', 'blog post'])(
    '%p is still a name — the non-vacuity half',
    (raw) => {
      expect(readName(raw, 'query')).toBe(raw);
    },
  );
});
