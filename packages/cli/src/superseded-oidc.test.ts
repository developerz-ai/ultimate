// `oidc-by-hand` read as code: what a string or a comment says of discovery is no sign-in slice,
// and a helper that reads the discovery document's key set address is one, whatever file it is in.

import { describe, expect, test } from 'bun:test';
import { SUPERSEDED_WORKAROUNDS } from './superseded';
import { matchSuperseded } from './superseded-match';

const PATH = '/.well-known/openid-configuration';

const hits = (text: string, path = 'apps/web/app/auth/sso.ts'): readonly string[] =>
  matchSuperseded(path, text, SUPERSEDED_WORKAROUNDS)
    .filter((hit) => hit.id === 'oidc-by-hand')
    .map((hit) => hit.at);

describe('unit · oidc-by-hand reads code, never prose', () => {
  test.each([
    ['a fix: telling an operator to curl it', `fix: 'curl -fsS $ISSUER${PATH}   # then sign in',`],
    ['a cause: naming the address', `cause: \`no answer from \${issuer}${PATH} in 5 s\`,`],
    ['a message naming the key', "cause: 'the discovery document has no doc.jwks_uri',"],
    ['a dotted name in a string', "const field = 'discovery.jwks_uri';"],
    ['a list of required keys', "const required = ['issuer', 'jwks_uri'];"],
    ['a comment closed on its line', `run(); /* reads ${PATH}, then doc.jwks_uri */`],
    ['text on a page', `const Help = () => <p>Open {issuer}${PATH} first</p>;`],
    ['a type', 'interface Discovery { readonly jwks_uri: string; issuer: string }'],
  ])('%s is not a sign-in slice', (_name, line) => {
    // The file does fetch: only what the line itself says is in question.
    expect(hits(`const me = await fetch(userinfo);\n${line}\n`)).toEqual([]);
  });

  test('an address nothing in the file asks for is not a fetch', () => {
    expect(hits(`export const links = { discovery: '${PATH}' };`)).toEqual([]);
  });

  test('a script or a workflow probing the issuer is no TypeScript to replace', () => {
    const probe = `curl -fsS "$ISSUER${PATH}"\n`;
    for (const path of ['bin/check-idp', 'scripts/idp.sh', '.github/workflows/idp.yml']) {
      expect([path, hits(probe, path)]).toEqual([path, []]);
    }
  });
});

describe('unit · oidc-by-hand finds the slice', () => {
  test('beside an error whose fix: names the path, at the fetch and not at the string', () => {
    const text = [
      `const fix = 'curl -fsS $ISSUER${PATH}   # then sign in';`,
      `const doc = await deps.fetch(\`\${issuer}${PATH}\`);`,
    ].join('\n');
    expect(hits(text)).toEqual(['apps/web/app/auth/sso.ts:2']);
  });

  test.each([
    ['a property', 'const keys = await fetch(doc.jwks_uri);', 1],
    ['an optional property', 'const keys = await load(doc?.jwks_uri);', 1],
    ['a quoted key', "const keys = await load(doc['jwks_uri']);", 1],
    ['a template', `const keys = await load(\`\${doc.jwks_uri}?v=1\`);`, 1],
    ['a destructured constant', 'const { jwks_uri } = await discovery();', 1],
    ['one wrapped over lines', 'const {\n  issuer,\n  jwks_uri: url,\n} = await discovery();', 3],
    ['a parameter', 'export const keysOf = ({ jwks_uri }: Discovery) => load(jwks_uri);', 1],
    [
      'a function’s',
      'export function keysOf({ jwks_uri }: Doc, at: Clock) {\n  load(jwks_uri);\n}',
      1,
    ],
  ])('a helper reading jwks_uri with no path in it: %s', (_name, text, line) => {
    const path = 'packages/shared/src/key-set.ts';
    expect(hits(text, path)).toEqual([`${path}:${String(line)}`]);
  });

  test('a client that parses the document by a schema is a client, not the provider', () => {
    const text = [
      'const Discovery = t.object({ issuer: t.string(), jwks_uri: t.string() });',
      `const doc = Discovery.parse(await (await fetch(issuer + '${PATH}')).json());`,
    ].join('\n');
    expect(hits(text)).toEqual(['apps/web/app/auth/sso.ts:2']);
  });

  test('a provider reading back the document it serves is still the provider', () => {
    const text = [
      "const doc = { issuer, jwks_uri: issuer + '/keys' };",
      'export const keysPath = new URL(doc.jwks_uri).pathname;',
    ].join('\n');
    expect(hits(text)).toEqual([]);
  });

  test('one assigning the address is not reading it', () => {
    expect(hits('doc.jwks_uri = new URL(keys, origin).href;')).toEqual([]);
  });

  // Each took 8 to 24 s at this size, four times that at twice it: `x doctor` read as hung.
  test.each([
    ['the key, over and over', 'jwks_uri '.repeat(40_000)],
    ['the key in one open brace', `{${'jwks_uri '.repeat(40_000)}`],
    ['an annotation of commas', `f({ jwks_uri }: ${'a, '.repeat(40_000)}`],
    ['annotations with no value', `jwks_uri;\n${'const a : '.repeat(40_000)}`],
  ])('a long file is read in one pass: %s', (_name, text) => {
    const started = Bun.nanoseconds();
    expect(hits(text)).toEqual([]);
    expect((Bun.nanoseconds() - started) / 1e6).toBeLessThan(2_000);
  });

  test('a destructured read is found however long, whatever else its braces name', () => {
    const rest = Array.from({ length: 400 }, (_, at) => `field_${String(at)}`).join(',\n  ');
    expect(
      hits(`const {\n  jwks_uri,\n  my_jwks_uri,\n  ${rest},\n} = await discovery();`),
    ).toEqual(['apps/web/app/auth/sso.ts:2']);
  });

  test('a constant after one with no value is still the path a provider answers', () => {
    const text = `let seen: string;\nconst at: string = '${PATH}';\nif (url.pathname === at) serve(await fetch(up));`;
    expect(hits(text)).toEqual([]);
  });

  test('an unclosed string, template or brace ends the read, never hangs it', () => {
    for (const open of ["'", '`', '`${', '{', '/*', "doc['"]) {
      const text = `fetch(a);\n${open}${` {jwks_uri ${PATH} `.repeat(2_000)}`;
      const started = Bun.nanoseconds();
      hits(text);
      expect([open, (Bun.nanoseconds() - started) / 1e6 < 2_000]).toEqual([open, true]);
    }
  });
});
