// The `hardcoded-secret` guard: no credential whose issuer signed it with a prefix is in the source.
// Five apps run a scanner in CI for this and three wrote one by hand; a scanner of the whole history
// (gitleaks) stays worth its CI job, and this one speaks before the commit that would need it.

import { guardCode } from './guard';
import { hardcodedSecretTest } from './guard-hardcoded-secret-test';
import type { GeneratedFile } from './naming';

/** Derived from the guard's name, never a literal: an `X_*` literal here is a FRAMEWORK code. */
const NAME = 'hardcoded-secret';
const CODE = guardCode(NAME);

const source =
  (): string => `// hardcoded-secret: no credential is written into the app's code or its configuration.
// \`x verify\` discovers every file in \`guards/\` and runs its \`guard\` inside the \`boundaries\`
// step — nothing registers this file, so nothing can forget to. A shipped.json "off" row drops it.
//
// Why: a committed key is in every clone and every image built since, and deleting the line leaves it
// in the history. Read: the code and the JSON under apps/ and packages/, the code under scripts/, bin/
// and guards/, the workflows, docker/, the files at the root and the two env files a repository
// commits, comments and strings alike. Known by what the issuer writes in front of it (\`ghp_\`, \`sk_live_\`, \`AKIA\`) and by its
// length, so a word such as \`secret = "…"\` is no finding. Not read: \`.env\`, \`.env.local\` and
// \`.env.production\`, which are where a value belongs; documents, SQL and fixtures of data; test keys
// (\`sk_test_\`), and a browser's key (\`AIza…\`), which every visitor is sent. Left alone: a value that
// is plainly made up (\`EXAMPLE\`, a run of the alphabet, few different characters).

import type { Finding, Guard } from '@ultimat3/cli';

/** The app owns the codes its own conventions raise — this one is named for the guard. */
const CODE = '${CODE}';

export interface SourceFile {
  /** App-root-relative POSIX path, so the finding names the file an author opens. */
  readonly path: string;
  readonly source: string;
}

interface Issued {
  readonly what: string;
  /** The variable its value moves to: what \`x secrets set\` is given. */
  readonly name: string;
  readonly re: RegExp;
}

/** Asked first: most files hold none of the marks, and are read once. */
const MARK =
  /AKIA|ASIA|gh[pousr]_|github_pat_|[sr]k_live_|xox[abeoprs]-|hooks\\.slack\\.com|npm_|sk-|SG\\.|PRIVATE KEY/;

const ISSUED: readonly Issued[] = [
  { what: 'an AWS access key', name: 'AWS_ACCESS_KEY_ID', re: /\\b(?:AKIA|ASIA)[A-Z2-7]{16}\\b/g },
  { what: 'a GitHub token', name: 'GITHUB_TOKEN', re: /\\bgh[pousr]_[A-Za-z0-9]{36,255}\\b/g },
  {
    what: 'a GitHub token',
    name: 'GITHUB_TOKEN',
    re: /\\bgithub_pat_[A-Za-z0-9]{22}_[A-Za-z0-9]{59}\\b/g,
  },
  {
    what: 'a live Stripe key',
    name: 'STRIPE_SECRET_KEY',
    re: /\\b[sr]k_live_[A-Za-z0-9]{20,247}\\b/g,
  },
  { what: 'a Slack token', name: 'SLACK_TOKEN', re: /\\bxox[abeoprs]-[A-Za-z0-9-]{20,255}/g },
  {
    what: 'a Slack webhook',
    name: 'SLACK_WEBHOOK_URL',
    re: /\\bhooks\\.slack\\.com\\/services\\/T[A-Z0-9]{8,12}\\/B[A-Z0-9]{8,12}\\/[A-Za-z0-9]{24}\\b/g,
  },
  { what: 'an npm token', name: 'NPM_TOKEN', re: /\\bnpm_[A-Za-z0-9]{36}\\b/g },
  {
    what: 'an Anthropic key',
    name: 'ANTHROPIC_API_KEY',
    re: /\\bsk-ant-[a-z]{2,10}\\d\\d-[\\w-]{80,120}/g,
  },
  {
    what: 'an OpenAI key',
    name: 'OPENAI_API_KEY',
    re: /\\bsk-(?:proj|svcacct|admin)-[\\w-]{40,200}/g,
  },
  {
    what: 'a SendGrid key',
    name: 'SENDGRID_API_KEY',
    re: /\\bSG\\.[\\w-]{22}\\.[\\w-]{43}/g,
  },
  {
    // The header with its key behind it: code that parses or writes a PEM names the header alone.
    what: 'a private key',
    name: 'PRIVATE_KEY',
    re: /-----BEGIN (?:[A-Z]{2,10} )?PRIVATE KEY-----(?:\\\\n|\\s){1,8}[A-Za-z0-9+/=]{40}/g,
  },
];

const MADE_UP = /example|abcdefgh|bcdefghi|12345678|87654321|deadbeef|fake|dummy|placeholder/i;
/** Below this a value of twenty characters and more was typed, not drawn. */
const DRAWN = 10;

const madeUp = (value: string): boolean =>
  MADE_UP.test(value) || new Set(value.slice(-32)).size < DRAWN;

/** Pure — the caller does the I/O — so the rule is testable without a filesystem. */
export function hardcodedSecrets(files: readonly SourceFile[]): readonly Finding[] {
  const findings: Finding[] = [];
  for (const { path, source } of files) {
    if (!MARK.test(source)) continue;
    const held = ISSUED.flatMap((issued) =>
      [...source.matchAll(issued.re)]
        .filter(([value]) => !madeUp(value))
        .map(({ index }) => ({ index, issued })),
    ).sort((a, b) => a.index - b.index);
    let line = 1;
    let counted = 0;
    for (const { index, issued } of held) {
      // They are in file order, so the lines are counted once, forwards.
      for (; counted < index; counted += 1) if (source[counted] === '\\n') line += 1;
      const at = \`\${path}:\${line}\`;
      findings.push({
        code: CODE,
        // Never the value: a finding is printed in a CI log.
        cause: \`\${at} holds \${issued.what}: whoever reads this repository, or an image built from it, can use it, and the history keeps it once the line is gone\`,
        fix: \`x secrets set \${issued.name}   # first revoke this one where it was issued and make another; then declare \${issued.name} in envSchema and read env.\${issued.name} at \${at}\`,
        at,
      });
    }
  }
  return findings;
}

/** One shared walk with the other guards, then what no other guard reads. */
const READ = [
  '{apps,packages}/**/*.{ts,tsx}',
  '{apps,packages}/**/*.{js,mjs,cjs}',
  '{scripts,bin,guards}/**/*.{ts,js,mjs,cjs,sh}',
  // On its own: inside braces a glob never enters a directory whose name starts with a dot.
  '.github/**/*.{yml,yaml}',
  'docker/**/*.{yml,yaml,json,env}',
  'docker/**/*Dockerfile*',
  '*Dockerfile*',
  '*.{ts,js,mjs,json,yml,yaml,toml}',
  '.env.{development,example}',
];
/**
 * Settings, and the key file a cloud provider hands out. Not data: what its folder or name calls a fixture,
 * inside the app or the package and not by the name of that.
 */
const JSON_CONFIG = '{apps,packages}/**/*.json';
const DATA = /^[^/]+\\/[^/]+\\/.*\\bfixtures?\\b/i;

export const guard: Guard = {
  summary: 'no credential is written into the code or its configuration',
  // Report-only where an app predates the rule; \`x new\` writes the "error" row.
  severity: 'warning',
  async check(_root, sources) {
    const read = await Promise.all(READ.map((glob) => sources.files(glob)));
    // By path: \`docker/Dockerfile.json\` answers to two of them, and its secret is one finding.
    const once = new Map(read.flat().map((file) => [file.path, file.text]));
    const json = (await sources.files(JSON_CONFIG)).filter((file) => !DATA.test(file.path));
    return [
      ...hardcodedSecrets([...once].map(([path, source]) => ({ path, source }))),
      // Listed in an app that gates this rule too, until a major: it was green before JSON was read.
      ...hardcodedSecrets(json.map((file) => ({ path: file.path, source: file.text }))).map(
        (finding) => ({ ...finding, severity: 'warning' as const }),
      ),
    ];
  },
};
`;

/** The rule as a file of its own, `guards/hardcoded-secret.ts`, and the test that proves it there. */
export const hardcodedSecretGuardFiles = (): readonly GeneratedFile[] => [
  { path: `guards/${NAME}.ts`, contents: source() },
  { path: `guards/${NAME}.test.ts`, contents: hardcodedSecretTest(CODE) },
];
