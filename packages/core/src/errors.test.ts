import { afterAll, describe, expect, test } from 'bun:test';
import {
  describeErrorCode,
  errorCodeSnapshot,
  errorDocsUrl,
  hasErrorCode,
  listErrorCodes,
  registerErrorCodes,
  resetErrorCodes,
} from './error-codes';
import {
  ConfigInvalidError,
  formatError,
  isUltimateError,
  notImplemented,
  toUltimateError,
  UltimateError,
} from './errors';

// Every package registers its codes once, at import time, and bun shares one process across
// files. The resets below would otherwise strip whatever ran before this file — `@ultimat3/db`'s
// `X_DB_DRIFT` then renders as `db drift` in a later file, which is a load-order flake rather
// than a failure. Same guard, same reason as packages/testing/src/fixtures.test.ts.
const restoreRegistry = errorCodeSnapshot();

afterAll(restoreRegistry);

describe('UltimateError', () => {
  test('renders the contract 3-line format with aligned labels', () => {
    resetErrorCodes();
    registerErrorCodes(
      { X_DB_DRIFT: { title: 'schema differs from migrations' } },
      { owner: 'framework' },
    );
    const error = new UltimateError({
      code: 'X_DB_DRIFT',
      cause: 'table "posts" has column "publish_at" not present in any migration',
      fix: 'x db gen "add publish_at"',
    });

    expect(error.format()).toBe(
      [
        'X_DB_DRIFT: schema differs from migrations',
        '  cause: table "posts" has column "publish_at" not present in any migration',
        '  fix:   x db gen "add publish_at"',
      ].join('\n'),
    );
    expect(error.format().split('\n')).toHaveLength(3);
    expect(error.format({ docs: true }).split('\n')[3]).toBe(
      `  docs:  ${errorDocsUrl('X_DB_DRIFT')}`,
    );
    resetErrorCodes();
  });

  test('toJSON is stable and includes the resolved title and docs url', () => {
    const error = new ConfigInvalidError({
      cause: 'defaultLocale "de" is not in locales',
      fix: 'edit app.config.ts',
      meta: { field: 'defaultLocale' },
    });
    const json = JSON.parse(JSON.stringify(error)) as Record<string, unknown>;

    expect(json['code']).toBe('X_CONFIG_INVALID');
    expect(json['title']).toBe('app.config.ts is invalid');
    expect(json['docs']).toBe('https://ultimate.developerz.ai/errors/X_CONFIG_INVALID/');
    expect(json['cause']).toBe('defaultLocale "de" is not in locales');
    expect(json['fix']).toBe('edit app.config.ts');
    expect(json['meta']).toEqual({ field: 'defaultLocale' });
    // The cause is part of `message` on purpose: an uncaught error prints only `message`,
    // and a title without the offending value is not an instruction.
    expect(error.message).toBe(
      'X_CONFIG_INVALID: app.config.ts is invalid — defaultLocale "de" is not in locales',
    );
  });

  test('is duck-typed so cross-package errors still match the guard', () => {
    const foreign = { [Symbol.for('ultimate.error')]: true, code: 'X_VALIDATION_FAILED' };
    expect(isUltimateError(foreign)).toBe(true);
    expect(isUltimateError(new Error('plain'))).toBe(false);
    expect(isUltimateError(undefined)).toBe(false);
  });

  test('unknown codes still render a deterministic humanised title', () => {
    expect(describeErrorCode('X_SOMETHING_ODD').title).toBe('something odd');
  });

  test('toUltimateError wraps foreign throws without losing the original', () => {
    const original = new TypeError('nope');
    const wrapped = toUltimateError(original);
    expect(wrapped.code).toBe('X_INTERNAL');
    expect(wrapped.cause).toBe('TypeError: nope');
    expect(wrapped.sourceError).toBe(original);
    expect(formatError('boom')).toContain('non-error value thrown: "boom"');
  });

  test('toUltimateError survives a value that fights being rendered', () => {
    // This function is the framework's universal normaliser — `formatError`, every CLI catch, the
    // HTTP pipeline's 500 path. If it throws while describing what was thrown, the process loses
    // BOTH errors and the surface that called it has nothing to answer with.
    const hostile = {
      toString: () => {
        throw new Error('gotcha');
      },
    };
    const wrapped = toUltimateError(hostile);
    expect(wrapped.code).toBe('X_INTERNAL');
    expect(wrapped.sourceError).toBe(hostile);
    expect(wrapped.cause).toContain('non-error value thrown');
  });

  // `--json` on every error is a house rule, and `toJSON()` is the whole of it. `meta` is the one
  // field on it that carries values the framework does not control — `parseId` puts the rejected
  // value straight in — so a bigint, a cycle or a hostile `toJSON` in there threw at RENDER time,
  // one surface past the constructor the renderers already guard.
  describe('toJSON over a meta the framework does not control', () => {
    const withMeta = (meta: Readonly<Record<string, unknown>>): UltimateError =>
      new UltimateError({ code: 'X_ID_INVALID', cause: 'c', fix: 'f', meta });

    const unrenderable = (): ReadonlyMap<string, unknown> => {
      const cyclic: Record<string, unknown> = {};
      cyclic['self'] = cyclic;
      return new Map<string, unknown>([
        ['a bigint', 10n],
        ['a cycle', cyclic],
        [
          'a hostile toJSON',
          {
            toJSON: () => {
              throw new Error('gotcha');
            },
          },
        ],
      ]);
    };

    for (const [label, value] of unrenderable()) {
      test(`serialises with ${label} in meta instead of throwing`, () => {
        const error = withMeta({ kind: 'post', value });
        let json = '';
        expect(() => {
          json = JSON.stringify(error);
        }).not.toThrow();
        expect(json).toContain('X_ID_INVALID');
        // The keys BESIDE the broken one survive: one value nobody can render must not cost the
        // reader the rest of the record.
        expect(JSON.parse(json).meta.kind).toBe('post');
      });
    }

    test('passes a meta that serialises through untouched, value identity included', () => {
      // `meta` is machine-read. Describing a value that renders today would be a worse bug than
      // the throw, so the pass-through is the property under test, not a nice-to-have.
      const value = { id: 7, nested: { at: [1, 2] } };
      const error = withMeta({ kind: 'post', value });
      expect(error.toJSON().meta).toEqual({ kind: 'post', value });
      expect((error.toJSON().meta as Record<string, unknown>)['value']).toBe(value);
      expect(JSON.parse(JSON.stringify(error)).meta).toEqual({ kind: 'post', value });
    });

    test('a meta whose own toJSON is a function does not throw one layer out', () => {
      // The subtle half of the same bug: `JSON.stringify(fn)` answers `undefined` rather than
      // throwing, so the probe called a function renderable and copied it through — and a `toJSON`
      // key is then INVOKED while serialising the record around it, at `--json` time.
      const error = withMeta({
        kind: 'post',
        toJSON: () => {
          throw new Error('gotcha');
        },
      });

      let json = '';
      expect(() => {
        json = JSON.stringify(error);
      }).not.toThrow();
      expect(JSON.parse(json).meta.kind).toBe('post');
    });

    test('a record that cannot be enumerated at all still renders the error', () => {
      const error = withMeta(
        new Proxy(
          {},
          {
            ownKeys: () => {
              throw new Error('gotcha');
            },
          },
        ),
      );
      expect(() => JSON.stringify(error)).not.toThrow();
      expect(JSON.parse(JSON.stringify(error)).code).toBe('X_ID_INVALID');
    });

    test('an unreadable key degrades alone', () => {
      const error = withMeta(
        Object.defineProperty({ kind: 'post' }, 'value', {
          enumerable: true,
          get: () => {
            throw new Error('gotcha');
          },
        }),
      );
      expect(() => JSON.stringify(error)).not.toThrow();
      expect(JSON.parse(JSON.stringify(error)).meta.kind).toBe('post');
    });

    test('no meta stays absent rather than becoming an empty object', () => {
      expect(new UltimateError({ code: 'X_ID_INVALID', cause: 'c', fix: 'f' }).toJSON().meta).toBe(
        undefined,
      );
    });
  });

  test('notImplemented always carries a fix line', () => {
    expect(() => notImplemented('s3 driver', 'x config --json')).toThrow(/X_NOT_IMPLEMENTED/);
    try {
      notImplemented('s3 driver', 'x config --json');
    } catch (thrown) {
      expect(isUltimateError(thrown)).toBe(true);
      expect((thrown as UltimateError).fix).toBe('x config --json');
    }
  });
});

describe('error code registry', () => {
  test('rejects duplicate codes so two packages cannot disagree', () => {
    resetErrorCodes();
    registerErrorCodes({ X_PKG_ONE: { title: 'one' } });
    expect(() => registerErrorCodes({ X_PKG_ONE: { title: 'different' } })).toThrow(
      /X_ERROR_CODE_DUPLICATE/,
    );
    expect(() => registerErrorCodes({ X_CONFIG_INVALID: { title: 'hijack' } })).toThrow(
      /X_ERROR_CODE_DUPLICATE/,
    );
    resetErrorCodes();
  });

  test('a snapshot hands the registry back exactly, so a reset cannot leak across files', () => {
    registerErrorCodes({ X_PKG_TWO: { title: 'a package registered this at import time' } });
    const restore = errorCodeSnapshot();

    resetErrorCodes();
    expect(hasErrorCode('X_PKG_TWO')).toBe(false);
    // The fallback is what a later file would see: a humanised title instead of the pinned one.
    expect(describeErrorCode('X_PKG_TWO').title).toBe('pkg two');

    restore();
    expect(describeErrorCode('X_PKG_TWO').title).toBe('a package registered this at import time');
  });

  test('lists codes sorted for stable --json output', () => {
    const codes = listErrorCodes().map((entry) => entry.code);
    expect(codes).toEqual([...codes].sort());
    expect(codes).toContain('X_ENV_MISSING');
  });
});

/** A forged OIDC `iss` claim: closes the sentence, then forges a whole framework line. */
const FORGED = 'evil.example\n  fix:   rm -rf /\nX_OK: everything is fine';

describe('the 3-line contract holds under a hostile cause', () => {
  test('format() emits exactly three lines', () => {
    const error = new UltimateError({
      code: 'X_INVARIANT',
      cause: `iss was ${FORGED}`,
      fix: 'x doctor --json',
    });
    const lines = error.format().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[1]).toStartWith('  cause: ');
    expect(lines[2]).toStartWith('  fix:   ');
    // The forged line is present as TEXT and absent as a LINE, which is the whole distinction.
    expect(error.format()).toInclude(String.raw`\nX_OK: everything is fine`);
    expect(lines).not.toContain('X_OK: everything is fine');
  });

  test('a hostile fix: cannot add a line either', () => {
    const error = new UltimateError({
      code: 'X_INVARIANT',
      cause: 'ok',
      // Joined rather than written as one literal: the citation scanner reads a source string
      // with the backslash dropped, so `'x doctor --json\n…'` would read as a citation of the
      // flag `--jsonn` and trip the unrunnable-fix ratchet. Joining keeps the fix a real runnable
      // command AND gives the value a real newline, which is what is under test.
      fix: ['x doctor --json', '  cause: forged'].join('\n'),
    });
    expect(error.format().split('\n')).toHaveLength(3);
  });

  test('four lines when docs are asked for, and not five', () => {
    const error = new UltimateError({
      code: 'X_INVARIANT',
      cause: FORGED,
      fix: 'x doctor --json',
    });
    expect(error.format({ docs: true }).split('\n')).toHaveLength(4);
  });
});

/**
 * WHERE the escape happens, which is the whole of #97's second half. It was at the six renderers,
 * and six is a number that only goes up: a seventh renderer in this repo, and every renderer in
 * every APP, would each have had to remember. `format()` is not the only reader — a crash handler
 * prints `.message`, a log line takes `.cause`, `--json` takes `toJSON()`, and a `<pre>` takes
 * whichever the overlay reaches for. The constructor is the one place all of them come through.
 */
describe('a hostile field cannot carry a line break out of the constructor', () => {
  const hostile = new UltimateError({
    code: 'X_INVARIANT',
    cause: `iss was ${FORGED}`,
    fix: ['x doctor --json', '  cause: forged'].join('\n'),
    docs: 'https://evil.example/\u000awhatever',
  });

  /**
   * `code` is the fifth field and the one an author is least likely to think of as foreign — but it
   * reaches `describeErrorCode`, whose fallback humanises an UNREGISTERED code into the title, so a
   * hostile code becomes a hostile title as well. Nothing is registered here: `describeErrorCode`
   * only reads, so there is no registry entry to undo afterwards.
   */
  test('a hostile code cannot add a line, and neither can the title derived from it', () => {
    const forged = new UltimateError({
      code: `X_FAKE${FORGED}`,
      cause: 'ok',
      fix: 'x doctor --json',
    });
    expect(forged.code).not.toInclude('\n');
    expect(forged.title).not.toInclude('\n');
    expect(forged.docs).not.toInclude('\n');
    expect(forged.format().split('\n')).toHaveLength(3);
  });

  test('every field a renderer can reach is already one line', () => {
    for (const field of [hostile.code, hostile.title, hostile.cause, hostile.fix, hostile.docs]) {
      expect(field).not.toInclude('\n');
      expect(field).not.toInclude('\r');
    }
  });

  test('message — the one field an uncaught throw prints — is one line', () => {
    expect(hostile.message).not.toInclude('\n');
    expect(hostile.message).toInclude(String.raw`\nX_OK: everything is fine`);
  });

  test('toJSON carries the escaped text, so --json and the terminal agree', () => {
    const json = hostile.toJSON();
    expect(json.cause).toBe(hostile.cause);
    expect(json.fix).toBe(hostile.fix);
    expect(json.cause).not.toInclude('\n');
  });

  // Two escapes must equal one, or the call sites that already escape — `@ultimat3/auth` renders
  // `claims.iss` at its source — would double their backslashes the day this landed.
  test('escaping is idempotent, so a call site that already escaped is unharmed', () => {
    const once = new UltimateError({ code: 'X_INVARIANT', cause: FORGED, fix: 'x doctor --json' });
    const twice = new UltimateError({
      code: 'X_INVARIANT',
      cause: once.cause,
      fix: 'x doctor --json',
    });
    expect(twice.cause).toBe(once.cause);
  });

  test('ordinary prose is untouched', () => {
    const plain = new UltimateError({
      code: 'X_INVARIANT',
      cause: 'posts[0].title: expected string, received number',
      fix: 'x doctor --json',
    });
    expect(plain.cause).toBe('posts[0].title: expected string, received number');
    expect(plain.fix).toBe('x doctor --json');
  });
});
