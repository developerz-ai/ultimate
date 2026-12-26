// What the red `typecheck` step says before anyone opens its output: how many errors, and the first
// one in the compiler's own words. "the project does not typecheck" over an action with no policy
// sent its author to read a log, and a missing translation key hid the command that fills it.

import { describe, expect, test } from 'bun:test';
import { typecheckFinding } from './verify-typecheck';

/** `tsc --pretty false`, as an app printed it for an action with no `policy:`. */
const NO_POLICY = `apps/web/app/post/actions/no-policy.ts(3,32): error TS2769: No overload matches this call.
  The last overload gave the following error.
    Property 'policy' is missing in type '{ input: ObjectSchema<{ id: StringSchema; }>; output: ObjectSchema<{ id: StringSchema; }>; handle({ input }: ActionHandlerArgs<ObjectSchema<{ id: StringSchema; }>>): Promise<...>; }' but required in type 'ActionDef<ObjectSchema<{ id: StringSchema; }>, ObjectSchema<{ id: StringSchema; }>, unknown>'.
`;
/** And for `t()` with a key no catalog has. */
const NO_KEY = `apps/web/app/post/missing-key.ts(3,45): error TS2345: Argument of type '"app.post.nope"' is not assignable to parameter of type '"admin.posts.field.archivedAt" | "admin.posts.field.createdAt" | ... 71 more ... | "site.home.title"'.
`;

/** The file that error is in: the key opens at the third line's 45th column, as tsc counts it. */
const KEY_FILE = `import { t } from './t';\n\n${'export const title = () => t('.padStart(44)}'app.post.nope');\n`;

/** A call, and the line and column its argument opens at, as tsc counts them. */
const placeOf = (call: string): readonly [string, number, number] => {
  const before = call.slice(0, call.indexOf("'")).split('\n');
  return [call, before.length, (before.at(-1)?.length ?? 0) + 1];
};

describe('unit · the finding of a red typecheck', () => {
  test('counts the errors and quotes the first, from its last line where the first says nothing', () => {
    const { cause, fix } = typecheckFinding(`${NO_POLICY}${NO_KEY}`);
    expect(cause).toStartWith("2 type errors, the first: Property 'policy' is missing in type '{");
    expect(fix).toStartWith('edit apps/web/app/post/actions/no-policy.ts:3 — ');
    expect(fix).toEndWith('then: x verify --only typecheck');
    // One line of a terminal, not the type the compiler spelled out: that is under the finding.
    expect(cause.length).toBeLessThan(260);
    expect(cause).toEndWith('…');
  });

  test('a mismatch keeps its own first line, with the detail that ends it', () => {
    const { cause } =
      typecheckFinding(`apps/web/a.ts(4,3): error TS2322: Type 'A' is not assignable to type 'B'.
  Types of property 'at' are incompatible.
    Type 'string' is not assignable to type 'Date'.
`);
    expect(cause).toBe(
      "1 type error: Type 'A' is not assignable to type 'B'. Type 'string' is not assignable to type 'Date'.",
    );
  });

  test('a t() key no catalog has names the command that says which file lacks it', () => {
    const { cause, fix } = typecheckFinding(NO_KEY, false, () => KEY_FILE);
    expect(cause).toContain('"app.post.nope"');
    expect(fix).toStartWith('x i18n check   # ');
    expect(fix).toContain('apps/web/app/post/missing-key.ts:3');
    expect(fix).toEndWith('then: x verify --only typecheck');
  });

  // `db.primary` for `db.replica` is refused in the very words a missing key is. Only the call says
  // which it was, so it is read where the compiler points.
  test('a dotted word refused by any other function stays an edit at its place', () => {
    const at = (source: string, line: number, column: number): string =>
      typecheckFinding(
        `a.ts(${String(line)},${String(column)}): error TS2345: Argument of type '"posts.raed"' is not assignable to parameter of type '"posts.read" | "posts.write"'.`,
        false,
        () => source,
      ).fix;
    for (const call of [
      "can('posts.raed')",
      "at('posts.raed')",
      "format('posts.raed')",
      // The last letter of a method that is no lookup.
      "db.t('posts.raed')",
      "this.t('posts.raed')",
      "db\n  .t('posts.raed')",
      "db?.t('posts.raed')",
      "my.blocks.heading('posts.raed')",
      // A lookup, and `x i18n check` reads no key off a member: its answer would be silence.
      "i18n.t('posts.raed')",
    ])
      expect(at(...placeOf(call)), call).toStartWith('edit a.ts:');
    for (const call of ["t('posts.raed')", "x = $t('posts.raed')", "blocks.heading('posts.raed')"])
      expect(at(...placeOf(call)), call).toStartWith('x i18n check   # ');
    // As Biome breaks a long call.
    expect(at("const x = t(\r\n  'posts.raed',\r\n);", 2, 3)).toStartWith('x i18n check   # ');
    // A file that cannot be read says nothing about the call.
    expect(typecheckFinding(NO_KEY).fix).toStartWith('edit apps/web/app/post/missing-key.ts:3 — ');
  });

  // Read whole for every first error, a generated file of megabytes cost the red gate its time too.
  test('the source is read only for an error that may be a missing key', () => {
    let read = 0;
    const sourceOf = (): string => {
      read += 1;
      return KEY_FILE;
    };
    typecheckFinding(NO_POLICY, false, sourceOf);
    typecheckFinding("a.ts(4,3): error TS2322: Type 'A' is not assignable.", false, sourceOf);
    expect(read).toBe(0);
    typecheckFinding(NO_KEY, false, sourceOf);
    expect(read).toBe(1);
  });

  test('a string that is no key of a catalog stays an edit', () => {
    for (const line of [
      `a.ts(1,2): error TS2345: Argument of type '"nope"' is not assignable to parameter of type '"site" | "app"'.`,
      `a.ts(1,2): error TS2345: Argument of type '"a.b"' is not assignable to parameter of type 'number'.`,
      `a.ts(1,2): error TS2345: Argument of type '"posts:raed"' is not assignable to parameter of type '"posts:read" | "posts:write"'.`,
    ]) {
      expect(typecheckFinding(line).fix).toStartWith('edit a.ts:1 — ');
    }
  });

  test('an error with no place, and output with no error in it, still answer', () => {
    const config = typecheckFinding("error TS5083: Cannot read file '/app/tsconfig.json'.\n");
    expect(config.cause).toBe("1 type error: Cannot read file '/app/tsconfig.json'.");
    expect(config.fix).toStartWith('x verify --only typecheck --json');
    expect(typecheckFinding('').cause).toBe('tsc failed and printed no error');
    // The cause and the fix are about one error: the edit was of a later file nobody had quoted.
    const both = typecheckFinding(
      `error TS5083: Cannot read file '/app/tsconfig.json'.\n${NO_KEY}`,
    );
    expect(both.cause).toStartWith(
      "2 type errors, the first: Cannot read file '/app/tsconfig.json'",
    );
    expect(both.fix).toStartWith('x verify --only typecheck --json');
  });

  test('a TS6305 another finding answers is neither counted nor quoted', () => {
    const stale = `a.ts(1,2): error TS6305: Output file 'x.d.ts' has not been built from source file 'x.ts'.\n`;
    const { cause } = typecheckFinding(`${stale}${stale}${NO_KEY}`, true);
    expect(cause).toStartWith('1 type error: Argument of type \'"app.post.nope"\'');
    expect(typecheckFinding(`${stale}${NO_KEY}`).cause).toStartWith(
      '2 type errors, the first: Output',
    );
  });
});
