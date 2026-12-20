// A stopped step's child text as its finding may repeat it: the last line printed and each argv,
// with every credential cut. A finding is published (`--json`, CI annotations, a PR comment), and
// what a child printed or was started with is data the gate never vetted.

import { isRedactedKey, REDACTED, redactUrlPassword } from '@ultimat3/core';

/** Shorter than this, a secret-named env value is a flag (`true`, `3000`) that would match anywhere. */
const MIN_ENV_SECRET = 6;

/** `NAME=value`, `NAME: value`, `--name=value`: the value a scheme word and its token, or one word. */
const ASSIGNED =
  /(?<![\w-])(-{0,2}[A-Za-z_][\w.-]*)(=|:[ \t]*)((?:Bearer|Basic|Token)[ \t]+\S+|"[^"]*"|'[^']*'|[^\s"',;]+)/gi;

/** `--name value`: the next word, unless it is itself a flag. */
const FLAG_VALUE = /(?<![\w-])(--?[A-Za-z][\w-]*)([ \t]+)(?!-)(\S+)/g;

const BEARER = /\b(Bearer|Basic)([ \t]+)(?!\[redacted\])\S+/g;

const named = (name: string): boolean => isRedactedKey(name.replace(/^-+/, ''));

/**
 * `text` with credentials cut: this process's secret-named env values wherever they appear (a
 * child inherits them), a URL's password, a secret-named assignment or flag's value, and a
 * `Bearer`/`Basic` token. Core's one name rule (`isRedactedKey`) decides what a name hides.
 */
export function redactedText(
  text: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const values = Object.entries(env)
    .flatMap(([name, value]) =>
      value !== undefined && value.length >= MIN_ENV_SECRET && isRedactedKey(name) ? [value] : [],
    )
    .sort((a, b) => b.length - a.length);
  let out = text;
  for (const value of values) out = out.replaceAll(value, REDACTED);
  out = redactUrlPassword(out);
  out = out.replace(ASSIGNED, (whole, name: string, sep: string) =>
    named(name) ? `${name}${sep}${REDACTED}` : whole,
  );
  out = out.replace(FLAG_VALUE, (whole, name: string, gap: string) =>
    named(name) ? `${name}${gap}${REDACTED}` : whole,
  );
  return out.replace(BEARER, `$1$2${REDACTED}`);
}

/** An argv as one line a finding may print: joined, then cut as `redactedText` cuts. */
export const redactedArgv = (argv: readonly string[]): string => redactedText(argv.join(' '));
