// `SchemaError`'s contract against `UltimateError`'s: same brand, same 3-line `format()`, and the
// same `message`. `message` is the ONLY field a runtime prints when an error escapes uncaught, so
// a message of just `code: title` names which rule fired and never which field, which is the
// opposite of "errors are instructions".

import { describe, expect, test } from 'bun:test';
import {
  DiscriminantInvalidError,
  isSchemaError,
  SchemaError,
  SchemaUnsupportedError,
  ValidationFailedError,
} from './errors';

describe('SchemaError.message', () => {
  test('carries the cause, because an uncaught escape prints nothing else', () => {
    const error = new SchemaError({
      code: 'X_SCHEMA_UNSUPPORTED',
      cause: 'the active provider cannot build a discriminated union',
      fix: 'configureSchemaProvider(builtinProvider)',
    });
    expect(error.message).toBe(
      'X_SCHEMA_UNSUPPORTED: the active schema provider cannot do this — the active provider cannot build a discriminated union',
    );
  });

  test('a subclass inherits it — the shape is the base constructor, not each class', () => {
    const unsupported = new SchemaUnsupportedError({
      cause: 'no coercion',
      fix: 'x doctor --json',
    });
    expect(unsupported.message).toContain('— no coercion');

    const discriminant = new DiscriminantInvalidError({
      cause: 'member 2 has no tag',
      fix: 'give every member a literal tag',
    });
    expect(discriminant.message).toContain('— member 2 has no tag');
  });

  test('a validation failure names the field in the one line a crash log prints', () => {
    const error = new ValidationFailedError(
      [{ path: 'body.title', expected: 'a string', received: '', message: 'expected a string' }],
      'body',
    );
    expect(error.message).toBe(
      'X_VALIDATION_FAILED: value did not match its schema — body.title: expected a string',
    );
  });

  test('the cause is escaped in the message too, so a forged line stays one line', () => {
    const error = new SchemaError({
      code: 'X_SCHEMA_UNSUPPORTED',
      cause: 'evil\n  fix:   rm -rf /',
      fix: 'x doctor --json',
    });
    expect(error.message.split('\n')).toHaveLength(1);
    expect(error.message).toContain(String.raw`evil\n`);
  });

  test('format() still renders the canonical three lines, and the two agree', () => {
    const error = new SchemaError({
      code: 'X_SCHEMA_UNSUPPORTED',
      cause: 'no provider',
      fix: 'x doctor --json',
    });
    const lines = error.format().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe('X_SCHEMA_UNSUPPORTED: the active schema provider cannot do this');
    expect(error.message.startsWith(`${lines[0]} — `)).toBe(true);
    expect(error.message.endsWith(error.cause)).toBe(true);
    expect(isSchemaError(error)).toBe(true);
  });
});

describe('the title table is read with Object.hasOwn, never the index alone', () => {
  // `SchemaErrorInit.code` is a bare `string` — a code an app or a provider chose — and `TITLES`
  // is a plain object, so `TITLES['constructor']` answered with the `Object` FUNCTION. The
  // constructor then handed that to `singleLine`, which called `.replace` on a function: the error
  // that reports a bad value died reporting it, and the caller got a `TypeError` in place of the
  // failure it raised. Same discriminator as `@ultimat3/action`'s `IRREGULAR[word]`.
  test.each(['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__'])(
    'a code named %s humanises rather than throwing',
    (code) => {
      const error = new SchemaError({ code, cause: 'a value', fix: 'x doctor --json' });
      expect(typeof error.title).toBe('string');
      expect(error.title).toBe(code.replace(/^X_/, '').toLowerCase().replaceAll('_', ' '));
      expect(error.format().split('\n')).toHaveLength(3);
    },
  );

  test('a declared code still renders its registered title', () => {
    const error = new SchemaError({
      code: 'X_VALIDATION_FAILED',
      cause: 'body.title: expected a string',
      fix: 'x doctor --json',
    });
    expect(error.title).toBe('value did not match its schema');
  });
});

describe('docs', () => {
  // Schema owns the one builder (`errorDocsUrl`) and core re-exports it, so there is no copy.
  test('every code schema declares points at its own page on the docs site', () => {
    for (const code of ['X_VALIDATION_FAILED', 'X_SCHEMA_UNSUPPORTED']) {
      const error = new SchemaError({ code, cause: 'a value', fix: 'x doctor --json' });
      expect(error.docs).toBe(`https://ultimate.developerz.ai/errors/${code}/`);
      expect(error.toJSON().docs).toBe(error.docs);
    }
  });

  // The site documents only the codes the framework ships: a page for `X_APP_OWNED` is a 404.
  test('a code schema does not declare gets no default link, as core gives an app code none', () => {
    const error = new SchemaError({
      code: 'X_APP_OWNED',
      cause: 'a value',
      fix: 'x doctor --json',
    });
    expect(error.docs).toBeUndefined();
    expect(Object.hasOwn(error.toJSON(), 'docs')).toBe(false);
    expect(error.format({ docs: true }).split('\n')).toHaveLength(3);
  });

  test("an app code's explicit docs is kept", () => {
    const error = new SchemaError({
      code: 'X_APP_OWNED',
      cause: 'a value',
      fix: 'x doctor --json',
      docs: 'docs://recipes/app-owned',
    });
    expect(error.docs).toBe('docs://recipes/app-owned');
  });

  test('an explicit docs still wins — the constant is the fallback, not an override', () => {
    const error = new SchemaError({
      code: 'X_VALIDATION_FAILED',
      cause: 'a value',
      fix: 'x doctor --json',
      docs: 'https://example.com/handbook',
    });
    expect(error.docs).toBe('https://example.com/handbook');
  });
});

describe('SchemaError reproduces the rest of UltimateError', () => {
  const error = new SchemaError({
    code: 'X_SCHEMA_UNSUPPORTED',
    cause: 'no coercion',
    fix: 'x doctor --json',
  });

  test('format() is 3 lines, and 4 with { docs: true }', () => {
    expect(error.format().split('\n')).toHaveLength(3);
    expect(error.format({ docs: true }).split('\n')).toEqual([
      'X_SCHEMA_UNSUPPORTED: the active schema provider cannot do this',
      '  cause: no coercion',
      '  fix:   x doctor --json',
      `  docs:  ${error.docs}`,
    ]);
  });

  test('retry is always present, and terminal: a refused value is refused on attempt five too', () => {
    expect(error.retry).toBe('terminal');
    expect(error.toJSON().retry).toBe('terminal');
    expect(new ValidationFailedError([]).toJSON().retry).toBe('terminal');
  });

  test('a meta that JSON cannot carry degrades by key instead of throwing at --json', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    const hostile = new SchemaError({
      code: 'X_SCHEMA_UNSUPPORTED',
      cause: 'no coercion',
      fix: 'x doctor --json',
      meta: { vendor: 'zod', big: 10n, cyclic, fn: () => 1 },
    });
    const json = JSON.parse(JSON.stringify(hostile)) as { meta: Record<string, unknown> };
    expect(json.meta['vendor']).toBe('zod');
    expect(typeof json.meta['big']).toBe('string');
    expect(typeof json.meta['cyclic']).toBe('string');
  });

  test('a meta that serialises is returned as it is, identity included', () => {
    const meta = { vendor: 'zod', issues: [{ path: 'a' }] };
    const plain = new SchemaError({ code: 'X_SCHEMA_UNSUPPORTED', cause: 'c', fix: 'f', meta });
    expect(plain.toJSON().meta).toBe(meta);
    expect(error.toJSON().meta).toBeUndefined();
  });

  test('a meta whose getter throws still renders', () => {
    const meta = Object.defineProperty({ ok: 1 }, 'bad', {
      enumerable: true,
      get: () => {
        throw new TypeError('no');
      },
    });
    const thrown = new SchemaError({ code: 'X_SCHEMA_UNSUPPORTED', cause: 'c', fix: 'f', meta });
    expect(JSON.parse(JSON.stringify(thrown)).meta).toEqual({
      ok: 1,
      bad: 'a value that cannot be read',
    });
  });
});
