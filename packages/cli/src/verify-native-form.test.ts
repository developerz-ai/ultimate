// The rider over a real page tree: a form posting to an action with no `native` is the finding, one
// that declares it is not, and an app that did not load answers nothing (its load findings do). On
// `main` the finding rides as a warning line — code, file:line and fix — never a red step.

import { describe, expect, test } from 'bun:test';
// why: Bun ships no `Bun.*` equivalent: `mkdtemp`/`rm` own a throwaway app root's lifetime.
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive; Bun.write takes one already joined.
import { join } from 'node:path';
import type { AnyAction } from '@ultimat3/action';
import { action } from '@ultimat3/action';
import { allow } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import { linkOnce } from './link-fixture';
import { nativeFormFindings, nativeFormWarnings } from './verify-native-form';

const declare = (name: string, native: boolean): AnyAction =>
  action({
    input: t.object({}),
    output: t.object({ id: t.string }),
    policy: allow(),
    ...(native ? { native: { success: () => '/done' } } : {}),
    handle: () => ({ id: 'x' }),
  }).named(name);

const loaded = async () => ({ findings: [] });

async function withPage(
  source: string,
  run: (root: string) => Promise<void>,
  file = 'app/posts/new/page.tsx',
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'x-native-form-'));
  try {
    await Bun.write(join(root, 'apps/web', file), source);
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const PAGE = [
  "const CREATE = derivePath('createPost').path;",
  '<form method="post" action={CREATE}></form>',
].join('\n');

describe('nativeFormFindings', () => {
  test('a form posting to an action with no native is X_NATIVE_FORM_UNANSWERED', async () => {
    await withPage(PAGE, async (root) => {
      const findings = await nativeFormFindings(root, loaded, () => [declare('createPost', false)]);
      expect(findings.map((f) => [f.code, f.at])).toEqual([
        ['X_NATIVE_FORM_UNANSWERED', 'apps/web/app/posts/new/page.tsx'],
      ]);
      expect(findings[0]?.cause).toContain('page.tsx:2');
    });
  });

  // Accept and Decline lived in `friends/ui/respond-form.tsx`, and the rider read `page.tsx` alone:
  // a person who pressed either was left on raw JSON while the gate said nothing.
  test.each([
    'app/friends/ui/respond-form.tsx',
    'site/pricing/ui/contact.tsx',
    'shared/ui/site-header.tsx',
    'app/layout.tsx',
  ])('a form in a component is a form on a page: %s', async (file) => {
    const run = async (root: string): Promise<void> => {
      const findings = await nativeFormFindings(root, loaded, () => [declare('createPost', false)]);
      expect(findings.map((f) => [f.at, f.cause.includes(`${file}:2`)])).toEqual([
        [`apps/web/${file}`, true],
      ]);
    };
    await withPage(PAGE, run, file);
  });

  test.each([
    'app/friends/ui/respond-form.test.tsx',
    'app/friends/ui/respond.island.tsx',
    'app/friends/ui/node_modules/lib/form.tsx',
  ])('not a form a reader without scripts is shown: %s', async (file) => {
    const run = async (root: string): Promise<void> => {
      expect(await nativeFormFindings(root, loaded, () => [declare('createPost', false)])).toEqual(
        [],
      );
    };
    await withPage(PAGE, run, file);
  });

  test('an action that declares native is answered', async () => {
    await withPage(PAGE, async (root) => {
      expect(await nativeFormFindings(root, loaded, () => [declare('createPost', true)])).toEqual(
        [],
      );
    });
  });

  test('matched by path too: a literal action URL is the action that serves it', async () => {
    const page = `<form method="post" action="${declare('deletePost', false).describe().path}">`;
    await withPage(page, async (root) => {
      const findings = await nativeFormFindings(root, loaded, () => [declare('deletePost', false)]);
      expect(findings).toHaveLength(1);
    });
  });

  test('an app that did not load is the load finding, not this one', async () => {
    await withPage(PAGE, async (root) => {
      const broken = async () => ({
        findings: [{ code: 'X_APP_LOAD_FAILED', cause: 'a fixture', fix: 'nothing: a fixture' }],
      });
      expect(await nativeFormFindings(root, broken, () => [declare('createPost', false)])).toEqual(
        [],
      );
    });
  });
});

/** The framework's packages, for an app whose actions import them as a real one does. */
const PACKAGES = Bun.fileURLToPath(new URL('../..', import.meta.url));
const CREATE = 'apps/web/app/posts/actions/create-post.ts';

/** An action module: `head` its imports, `body` its handler's. */
const createPost = (
  head: string,
  body: string,
): string => `import { action } from '@ultimat3/action';
import { allow } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
${head}
export const createPost = action({
  input: t.object({}),
  output: t.object({ id: t.string }),
  policy: allow(),
  handle: async () => {
    ${body}
    return { id: 'x' };
  },
}).named('createPost');
`;

/** The findings of an app holding `files`, its page's form posting to the action `CREATE` exports. */
async function findingsOf(files: Readonly<Record<string, string>>): Promise<readonly string[]> {
  const root = await mkdtemp(join(tmpdir(), 'x-native-redirect-'));
  try {
    await mkdir(join(root, 'node_modules/@ultimat3'), { recursive: true });
    for (const name of ['action', 'http', 'policy', 'schema']) {
      linkOnce(join(PACKAGES, name), join(root, 'node_modules/@ultimat3', name));
    }
    await Bun.write(join(root, 'apps/web/app/posts/new/page.tsx'), PAGE);
    for (const [path, text] of Object.entries(files)) await Bun.write(join(root, path), text);
    const module = (await import(join(root, CREATE))) as { readonly createPost: AnyAction };
    const load = async () => ({ findings: [], files: [CREATE] });
    const found = await nativeFormFindings(root, load, () => [module.createPost]);
    return found.map((finding) => finding.code);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

// #1868: `setRedirect()` inside `handle` answers the browser with a page as `native` does, and an
// app's own helper calls it as often as the handler itself.
describe('a handler that redirects answers the form', () => {
  const HTTP = "import { setRedirect } from '@ultimat3/http';";
  const FINISH = "import { finish } from '../finish';";
  const finish = 'apps/web/app/posts/finish.ts';

  test('by calling setRedirect itself', async () => {
    expect(await findingsOf({ [CREATE]: createPost(HTTP, "setRedirect('/posts');") })).toEqual([]);
  });

  test('under another name, or through the package', async () => {
    const renamed = "import { setRedirect as goTo } from '@ultimat3/http';";
    expect(await findingsOf({ [CREATE]: createPost(renamed, "goTo('/posts');") })).toEqual([]);
    const all = "import * as http from '@ultimat3/http';";
    expect(await findingsOf({ [CREATE]: createPost(all, "http.setRedirect('/posts');") })).toEqual(
      [],
    );
  });

  test('through a helper of its own file, and one of another', async () => {
    const local = `${HTTP}\nconst done = (): void => setRedirect('/posts');`;
    expect(await findingsOf({ [CREATE]: createPost(local, 'done();') })).toEqual([]);
    const files = {
      [CREATE]: createPost(FINISH, 'finish();'),
      [finish]: `${HTTP}\nexport function finish(): void {\n  setRedirect('/posts');\n}\n`,
    };
    expect(await findingsOf(files)).toEqual([]);
  });

  test('through a barrel and a second helper', async () => {
    const files = {
      [CREATE]: createPost("import { leave } from '../../shared';", 'leave();'),
      'apps/web/app/shared/index.ts': "export { finish as leave } from '../posts/finish';\n",
      [finish]:
        "import { answers } from './answers';\nexport const finish = () => answers.land('/posts');\n",
      'apps/web/app/posts/answers.ts': `${HTTP}\nexport const answers = { land: (to: string) => setRedirect(to) };\n`,
    };
    expect(await findingsOf(files)).toEqual([]);
  });

  test('through an `export *` and a name taken out of an object', async () => {
    const files = {
      [CREATE]: createPost("import { finish } from '../../shared';", 'finish();'),
      'apps/web/app/shared/index.ts': "export * from '../posts/finish';\n",
      [finish]: `${HTTP}\nexport const { finish } = { finish: () => setRedirect('/posts') };\n`,
    };
    expect(await findingsOf(files)).toEqual([]);
  });

  test('through the factory that wrote the handler', async () => {
    const files = {
      [CREATE]:
        "import { formAction } from '../form-action';\nexport const createPost = formAction('createPost', '/posts');\n",
      'apps/web/app/posts/form-action.ts': `${createPost(HTTP, 'setRedirect(to);')
        .replace(
          'export const createPost = action(',
          'export const formAction = (name: string, to: string) => action(',
        )
        .replace(".named('createPost')", '.named(name)')}`,
    };
    expect(await findingsOf(files)).toEqual([]);
  });

  test('a redirect the handler never reaches is no answer', async () => {
    const files = {
      [CREATE]: createPost("import { count } from '../finish';", 'count();'),
      [finish]: `${HTTP}\nexport const count = () => 1;\nexport const finish = () => setRedirect('/posts');\n`,
    };
    expect(await findingsOf(files)).toEqual(['X_NATIVE_FORM_UNANSWERED']);
    // The app's own function of that name, and another of the package's, answer no browser.
    const own = 'const setRedirect = (to: string): string => to;';
    const theirs = "import { setRedirect } from '../finish';";
    const other = "import { useRequestHeader as setRedirect } from '@ultimat3/http';";
    for (const head of [own, theirs, other]) {
      const text = createPost(head, "if (Date.now() < 0) setRedirect('/posts');");
      const module = 'export const setRedirect = (to: string): string => to;\n';
      expect([head, await findingsOf({ [CREATE]: text, [finish]: module })]).toEqual([
        head,
        ['X_NATIVE_FORM_UNANSWERED'],
      ]);
    }
    const word = createPost('', "const say = 'setRedirect()'; void say; // setRedirect('/posts')");
    expect(await findingsOf({ [CREATE]: word })).toEqual(['X_NATIVE_FORM_UNANSWERED']);
  });

  test('helpers that call each other, and a chain with no end in sight, end the walk', async () => {
    const files = {
      [CREATE]: createPost(FINISH, 'if (Date.now() < 0) finish();'),
      [finish]: "import { again } from './again';\nexport const finish = (): void => again();\n",
      'apps/web/app/posts/again.ts':
        "import { finish } from './finish';\nexport const again = (): void => finish();\n",
    };
    expect(await findingsOf(files)).toEqual(['X_NATIVE_FORM_UNANSWERED']);
    const chain = Array.from({ length: 40 }, (_, i) => `const f${i} = (): void => f${i + 1}();`);
    const long = `${HTTP}\n${chain.join('\n')}\nconst f40 = (): void => setRedirect('/posts');`;
    expect(await findingsOf({ [CREATE]: createPost(long, 'f0();') })).toEqual([
      'X_NATIVE_FORM_UNANSWERED',
    ]);
  });
});

describe('nativeFormWarnings', () => {
  test('one line per unanswered form: the code, the page and line, the fix', async () => {
    await withPage(PAGE, async (root) => {
      const warnings = await nativeFormWarnings(root, loaded, () => [declare('createPost', false)]);
      expect(warnings).toHaveLength(1);
      const [line] = warnings;
      expect(line).toStartWith('X_NATIVE_FORM_UNANSWERED apps/web/app/posts/new/page.tsx:2');
      expect(line).toContain("fix: native: { success: (output) => '/where-it-lands' }");
    });
  });

  test('an answered form warns about nothing', async () => {
    await withPage(PAGE, async (root) => {
      expect(await nativeFormWarnings(root, loaded, () => [declare('createPost', true)])).toEqual(
        [],
      );
    });
  });
});
