// The `hardcoded-secret` guard as the gate runs it: each issuer's own shape, what is plainly made up,
// where it reads and where it never does. No value is written whole here: every scanner that reads
// this repository would list it.

import { describe, expect, test } from 'bun:test';
import { guardSources } from '../guard-sources';
import { shippedGuardReport } from './shipped-guard-fixture';

const REPO = Bun.fileURLToPath(new URL('../../../..', import.meta.url));
const NAME = 'hardcoded-secret';

/** Drawn once, so a run of it has the shape and the spread of a real one and is nobody's. */
const DRAWN =
  'q7RzK2mWvX9tLbN4hYcP6sJdF8gTaU3eQnZ5rHxV1wBkM0yCpG7iSoEjDfAuXlTq2N9vRb4KzWm6LhYc8PsJtF3gUaQe5nZr';
const drawn = (length: number): string => DRAWN.slice(0, length);

const VALUES: readonly (readonly [string, string, string])[] = [
  ['an AWS access key', `AKIA${'Q7RZK2MWVX4TLBN5HYCP'.slice(0, 16)}`, 'AWS_ACCESS_KEY_ID'],
  ['a GitHub token', `ghp_${drawn(36)}`, 'GITHUB_TOKEN'],
  ['a GitHub token', `github_pat_${drawn(22)}_${drawn(59)}`, 'GITHUB_TOKEN'],
  ['a live Stripe key', `sk_live_${drawn(24)}`, 'STRIPE_SECRET_KEY'],
  ['a Slack token', `xoxb-731905482617-${drawn(24)}`, 'SLACK_TOKEN'],
  [
    'a Slack webhook',
    `https://hooks.slack.com/services/T7RZK2MWV/B9TLBN4HY/${drawn(24)}`,
    'SLACK_WEBHOOK_URL',
  ],
  ['an npm token', `npm_${drawn(36)}`, 'NPM_TOKEN'],
  ['an Anthropic key', `sk-ant-api03-${drawn(93)}`, 'ANTHROPIC_API_KEY'],
  ['an OpenAI key', `sk-proj-${drawn(64)}`, 'OPENAI_API_KEY'],
  ['a SendGrid key', `SG.${drawn(22)}.${drawn(43)}`, 'SENDGRID_API_KEY'],
  [
    'a private key',
    `-----BEGIN ${'PRIVATE'} KEY-----\\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj${drawn(20)}`,
    'PRIVATE_KEY',
  ],
];

const reported = async (files: Readonly<Record<string, string>>) => {
  const { findings, warnings } = await shippedGuardReport(NAME, files);
  // Report-only: an app that predates the rule stays green.
  expect(findings).toEqual([]);
  return warnings;
};

describe('unit · shipped guard · hardcoded-secret', () => {
  test.each(VALUES)(
    '%s is a warning at its line, its value never printed',
    async (what, value, name) => {
      const path = 'apps/web/app/pay/service.ts';
      const [finding, ...rest] = await reported({ [path]: `// pay\nconst key = '${value}';\n` });
      expect(rest).toEqual([]);
      expect([finding?.code, finding?.at]).toEqual(['X_HARDCODED_SECRET', `${path}:2`]);
      expect(finding?.cause).toContain(`holds ${what}`);
      expect(finding?.fix).toStartWith(`x secrets set ${name} `);
      expect(`${finding?.cause}${finding?.fix}`).not.toContain(value.slice(-20));
    },
  );

  test('it is read where a repository commits one, and never where a value belongs', async () => {
    const line = `STRIPE_SECRET_KEY=sk_live_${drawn(24)}\n`;
    const committed = [
      '.env.development',
      '.env.example',
      '.github/workflows/ci.yml',
      'Dockerfile',
      'app.config.ts',
      'docker/Dockerfile',
      'docker/docker-compose.prod.yml',
      'docker/jobs/worker.Dockerfile',
      'packages/db/seeds/dev.ts',
      'scripts/pay.sh',
    ];
    const elsewhere = ['.env', '.env.local', '.env.production', 'node_modules/a/index.ts'];
    const files = Object.fromEntries([...committed, ...elsewhere].map((path) => [path, line]));
    expect((await reported(files)).map((finding) => finding.at).sort()).toEqual(
      committed.map((path) => `${path}:1`),
    );
  });

  test('a file two of its patterns name holds one finding', async () => {
    const line = `{ "key": "sk_live_${drawn(24)}" }\n`;
    const twice = ['docker/Dockerfile.config.json', 'Dockerfile.dev.json'];
    const warnings = await reported(Object.fromEntries(twice.map((path) => [path, line])));
    expect(warnings.map((finding) => finding.at).sort()).toEqual(
      twice.map((at) => `${at}:1`).sort(),
    );
  });

  test('a setting and a cloud provider`s key file are read, a fixture of data is not', async () => {
    const pem = `-----BEGIN ${'PRIVATE'} KEY-----\\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj${drawn(20)}`;
    const files = {
      'packages/pay/settings.json': `{\n  "stripe": "sk_live_${drawn(24)}"\n}\n`,
      'apps/web/service-account.json': `{ "private_key": "${pem}" }\n`,
      'packages/pay/fixtures/charge.json': `{ "key": "sk_live_${drawn(24)}" }\n`,
      'packages/pay/src/charge-fixture.json': `{ "key": "sk_live_${drawn(24)}" }\n`,
    };
    const expected = ['apps/web/service-account.json:1', 'packages/pay/settings.json:2'];
    expect((await reported(files)).map((finding) => finding.at)).toEqual(expected);
    // Nor is an app red for it that gates the rule: JSON is read since 33.6.
    const gated = await shippedGuardReport(
      NAME,
      { ...files, Dockerfile: `# ghp_${drawn(36)}\n` },
      { mode: 'error' },
    );
    expect(gated.findings.map((finding) => finding.at)).toEqual(['Dockerfile:1']);
    expect(gated.warnings.map((finding) => finding.at)).toEqual(expected);
  });

  test('a workspace named for fixtures is code like any other: its settings are read', async () => {
    const line = `{ "key": "sk_live_${drawn(24)}" }\n`;
    const read = ['apps/fixtures/settings.json', 'packages/fixture-tools/settings.json'];
    const data = 'packages/fixture-tools/src/fixtures/charge.json';
    const files = Object.fromEntries([...read, data].map((path) => [path, line]));
    expect((await reported(files)).map((finding) => finding.at)).toEqual(
      read.map((path) => `${path}:1`),
    );
  });

  test('two on one line are two, and the lines after them are counted right', async () => {
    const path = 'scripts/a.ts';
    const key = `sk_live_${drawn(24)}`;
    const warnings = await reported({ [path]: `\n${key} ghp_${drawn(36)}\n\n${key}\n` });
    expect(warnings.map((finding) => finding.at)).toEqual([`${path}:2`, `${path}:2`, `${path}:4`]);
  });

  test('a value plainly made up, a test key and a bare prefix are right', async () => {
    const source = [
      `AKIAIOSFODNN7${'EXAMPLE'}`,
      `ghp_${'abcdefghijklmnopqrstuvwxyz0123456789'}`,
      `ghp_${'x'.repeat(36)}`,
      `sk_live_${'ab12'.repeat(8)}`,
      `sk_test_${drawn(24)}`,
      `AIza${drawn(35)}`,
      "key.startsWith('sk_live_')",
      '/-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/',
      "['-----BEGIN PRIVATE KEY-----', body, '-----END PRIVATE KEY-----'].join('\\n')",
      'https://hooks.slack.com/services/T000/B000/XXXX',
    ].join('\n');
    expect(await reported({ 'apps/web/app/a.ts': source })).toEqual([]);
  });

  test('input that closes nothing ends the scan: a megabyte of prefixes', async () => {
    const open = `-----BEGIN ${'PRIVATE'} KEY-----${'\n'.repeat(8)}`;
    const source = `${'sk-ant-'.repeat(40_000)}${'xoxb-'.repeat(60_000)}${open.repeat(8_000)}`;
    expect(await reported({ 'apps/web/app/a.ts': source })).toEqual([]);
  }, 5_000);
});

test("the framework's own code holds none", async () => {
  const { hardcodedSecretGuardFiles } = await import('./guard-hardcoded-secret');
  const [rule] = hardcodedSecretGuardFiles();
  expect(rule?.path).toBe('guards/hardcoded-secret.ts');
  const files = await guardSources(REPO).files('{packages,scripts}/**/*.ts');
  expect(files.length).toBeGreaterThan(1_000);
  const held = files.filter((file) =>
    /\bsk_live_[A-Za-z0-9]{20,}\b|\bghp_[A-Za-z0-9]{36}\b/.test(file.text),
  );
  expect(held.map((file) => file.path)).toEqual([]);
}, 30_000);
