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
    const { cause, fix } = typecheckFinding(NO_KEY);
    expect(cause).toContain('"app.post.nope"');
    expect(fix).toStartWith('x i18n check   # ');
    expect(fix).toContain('apps/web/app/post/missing-key.ts:3');
    expect(fix).toEndWith('then: x verify --only typecheck');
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
