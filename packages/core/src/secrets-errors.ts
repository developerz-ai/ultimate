// Single responsibility: the seven X_SECRETS_* conditions and the errors that carry them. Split
// from `secrets.ts` so the crypto module reads as crypto — and there are seven codes rather than
// one "secrets are broken" because each names a different thing an operator did and a different
// command that undoes it. No error here ever carries a key, a ciphertext or a decrypted value.

import { registerErrorCodes } from './error-codes';
import { renderCauseValue, renderFixShellArg } from './error-render';
import { UltimateError } from './errors';

/** Codes `@ultimat3/core` owns for the encrypted-secrets file. */
export const SECRETS_ERROR_CODES = [
  'X_SECRETS_KEY_MISSING',
  'X_SECRETS_KEY_INVALID',
  'X_SECRETS_KEY_MISMATCH',
  'X_SECRETS_FILE_MISSING',
  'X_SECRETS_FILE_INVALID',
  'X_SECRETS_TAMPERED',
  'X_SECRETS_PLAINTEXT_INVALID',
] as const;

export type SecretsErrorCode = (typeof SECRETS_ERROR_CODES)[number];

const SECRETS_ERROR_TITLES: Readonly<Record<SecretsErrorCode, string>> = {
  X_SECRETS_KEY_MISSING: 'no master key for the encrypted secrets file',
  X_SECRETS_KEY_INVALID: 'the master key is not 32 bytes of hex or base64',
  X_SECRETS_KEY_MISMATCH: 'the secrets file was sealed with a different master key',
  X_SECRETS_FILE_MISSING: 'the encrypted secrets file does not exist',
  X_SECRETS_FILE_INVALID: 'the encrypted secrets file is not a readable envelope',
  X_SECRETS_TAMPERED: 'the secrets file failed its authentication tag',
  X_SECRETS_PLAINTEXT_INVALID: 'the decrypted secrets are not a flat map of env values',
};

// Registered here rather than in `core-error-codes.ts`'s `CORE_CODE_TITLES` because these codes and the
// module that throws them ship together: `registerErrorCodes` is the documented way a set of codes
// joins the registry, and it raises `X_ERROR_CODE_DUPLICATE` if anything else ever claims one.
registerErrorCodes(
  Object.fromEntries(
    Object.entries(SECRETS_ERROR_TITLES).map(([code, title]) => [code, { title }]),
  ),
  { owner: 'framework' },
);

/**
 * Where a path lands in one of these commands. Every one of them is meant to be PASTED, and the
 * path is data: `x secrets` takes the app root, so `at` and `keyPath` are `join(root, …)`. The
 * `X_SECRETS_KEY_MISSING` line is the sharpest of them — the value sits inside a `$(cat …)`, so a
 * second `$(…)` in it substitutes before `cat` is reached at all.
 */
const SECRETS_FILE_PLACEHOLDER = '<the secrets file the cause names>';

/**
 * A variable name, and nothing else. `export ${name}=…` puts the name in a COMMAND position, where
 * `PATH; curl … | sh` is two commands rather than a variable nobody declared — and there is no
 * quoting that makes a non-name assignable, so the line degrades to prose instead.
 */
const ENV_VAR_NAME = /^[A-Z_][A-Z0-9_]*$/;

/**
 * No key in the environment and none on disk, while an encrypted file exists. Deliberately fatal
 * rather than a warning: booting without the secrets a deploy was configured with produces an app
 * that authenticates against nothing and reports itself healthy.
 */
export class SecretsKeyMissingError extends UltimateError {
  /** `source`: the `name` of an app-installed `SecretSource` that answered no key. */
  constructor(input: { envVar: string; keyPath: string; source?: string }) {
    super({
      code: 'X_SECRETS_KEY_MISSING',
      cause:
        input.source === undefined
          ? `${input.envVar} is unset and ${input.keyPath} does not exist, so nothing can open the encrypted secrets`
          : `the secret source ${renderCauseValue(input.source)} installed from runtime.ts answered no master key, so nothing can open the encrypted secrets`,
      fix:
        input.source !== undefined
          ? 'export const runtime = { secretSource }   # apps/<app>/runtime.ts — that source must answer a master key (check the KMS key or Vault path it reads); delete it to fall back to ULTIMATE_SECRETS_KEY, then .secrets.key'
          : ENV_VAR_NAME.test(input.envVar)
            ? `export ${renderFixShellArg(input.envVar, 'ULTIMATE_SECRETS_KEY')}="$(cat ${renderFixShellArg(input.keyPath, '<the key file the cause names>')})"   # in a repo that has no key yet: x secrets init`
            : "set the variable this error's cause names to the contents of the key file beside it, in whatever way this shell spells an assignment — in a repo that has no key yet: x secrets init",
      meta: {
        keyPath: input.keyPath,
        ...(input.source === undefined ? {} : { source: input.source }),
      },
    });
  }
}

/** Where a key was read, from its `at`: the env var, a key file (live or staged), or an app's source. */
const keySourceOf = (at: string): 'env' | 'file' | 'source' =>
  at === 'ULTIMATE_SECRETS_KEY' ? 'env' : /\.secrets\.key(\.next)?$/.test(at) ? 'file' : 'source';

/** Key material that is not 32 bytes of hex or base64. A truncated paste is the usual cause. */
export class SecretsKeyInvalidError extends UltimateError {
  constructor(input: { at: string; found: number; expected: number }) {
    const from = keySourceOf(input.at);
    super({
      code: 'X_SECRETS_KEY_INVALID',
      // The lost-key sentence is CAUSE, not fix: a `fix:` is one command, and no command restores
      // a key file — so the file branch says what cannot be done here and the fix measures it.
      cause:
        from === 'env'
          ? `the master key in ${input.at} is ${input.found} character(s); an AES-256 key is ${input.expected} lowercase hex characters, or the same 32 bytes in base64`
          : from === 'file'
            ? `the master key in ${input.at} is ${input.found} character(s); an AES-256 key is ${input.expected} lowercase hex characters, or the same 32 bytes in base64 — the key FILE is what is wrong, so re-exporting it changes nothing: restore it from wherever the team keeps the key, because a lost key cannot be recovered or regenerated`
            : `the master key the installed secret source read at ${renderCauseValue(input.at)} is ${input.found} character(s); an AES-256 key is ${input.expected} lowercase hex characters, or the same 32 bytes in base64`,
      // Branches on WHERE the bad key was read. From the variable, re-reading the file repairs
      // it. From the FILE, that same line reads the truncated file into the variable and is
      // refused again, so the command is the measurement that says when the restore worked. From
      // an app's source (a KMS ARN, a Vault path) there is no file to measure: the source is fixed.
      fix:
        from === 'env'
          ? `export ULTIMATE_SECRETS_KEY="$(cat .secrets.key)"   # the key file holds the ${input.expected} characters on one line`
          : from === 'file'
            ? `wc -c ${renderFixShellArg(input.at, '<the key file the cause names>')}   # a hex key and its newline count ${input.expected + 1}, a base64 one 45: a file of another length is truncated or padded, one of these lengths holds another character; restore either`
            : `export const runtime = { secretSource }   # apps/<app>/runtime.ts — that source must answer the key as ${input.expected} lowercase hex characters (hex-encode a KMS data key)`,
      meta: { at: input.at },
    });
  }
}

/**
 * The same condition under the same code, for a key that is NOT the current one: a malformed entry
 * of a ring variable (`ULTIMATE_SECRETS_RETIRED_KEYS`). Its own class because its repair is an
 * edit of that variable — the current key is fine, and re-exporting it changes nothing — and
 * because a class has one literal `fix:`, which is what `x errors explain` prints without an
 * instance. A variable name that is not one never reaches the line.
 */
export class SecretsRingKeyInvalidError extends UltimateError {
  constructor(input: { at: string; found: number; expected: number; variable: string }) {
    const variable = ENV_VAR_NAME.test(input.variable)
      ? input.variable
      : 'the variable the cause names';
    super({
      code: 'X_SECRETS_KEY_INVALID',
      cause: `the master key in ${input.at} is ${input.found} character(s); an AES-256 key is ${input.expected} lowercase hex characters, or the same 32 bytes in base64`,
      fix: `x secrets edit   # ${variable} holds ${input.expected}-character lowercase hex keys separated by commas: correct or remove the entry the cause names — the variable is a line of secrets.enc.json, and a platform that ALSO sets it wins, so correct it there too`,
      meta: { at: input.at },
    });
  }
}

/**
 * A well-formed key that is not the one this file was sealed with. Distinguishable from tampering
 * only because the envelope carries a key id — a domain-separated SHA-256 of the key, which is
 * safe to commit and is what turns "it will not decrypt" into two different instructions.
 */
export class SecretsKeyMismatchError extends UltimateError {
  constructor(input: { at: string; keyAt: string; sealedWith: string; found: string }) {
    super({
      code: 'X_SECRETS_KEY_MISMATCH',
      cause: `${input.at} was sealed with master key ${input.sealedWith} and ${input.keyAt} holds ${input.found}`,
      // The key id stays in `cause` and in `meta`, and never in the COMMAND: it is read out of the
      // envelope of a file on disk, so it is text this process did not write, and a `\n` in it ends
      // the trailing `#` comment and appends whatever follows as a second command to run.
      fix: `git checkout -- ${renderFixShellArg(input.at, SECRETS_FILE_PLACEHOLDER)}   # or point ULTIMATE_SECRETS_KEY at the key whose id the cause names`,
      meta: { at: input.at, sealedWith: input.sealedWith, found: input.found },
    });
  }
}

/** No encrypted file at all — this repo has never run `x secrets init`. */
export class SecretsFileMissingError extends UltimateError {
  constructor(input: { at: string }) {
    super({
      code: 'X_SECRETS_FILE_MISSING',
      cause: `${input.at} does not exist, so this app declares no encrypted secrets`,
      fix: 'x secrets init',
      meta: { at: input.at },
    });
  }
}

/**
 * The envelope itself will not parse: not JSON, an unknown version or algorithm, a header field
 * that is not base64, or a body too short to hold a 16-byte tag. Separate from `X_SECRETS_TAMPERED`
 * because nothing here got as far as authentication — this is a file a merge or an editor mangled.
 */
export class SecretsFileInvalidError extends UltimateError {
  constructor(input: { at: string; reason: string }) {
    super({
      code: 'X_SECRETS_FILE_INVALID',
      cause: `${input.at} ${input.reason}`,
      fix: `git checkout -- ${renderFixShellArg(input.at, SECRETS_FILE_PLACEHOLDER)}   # this file is written only by x secrets, never by hand`,
      meta: { at: input.at },
    });
  }
}

/**
 * The AES-256-GCM tag rejected the ciphertext or the header bound into it as AAD. Under a key whose
 * id already matched, that means the committed bytes changed after they were sealed — a bad merge,
 * a partial write, or an edit. Silent garbage is the alternative this code exists to prevent.
 */
export class SecretsTamperedError extends UltimateError {
  constructor(input: { at: string }) {
    super({
      code: 'X_SECRETS_TAMPERED',
      cause: `the AES-256-GCM authentication tag rejected ${input.at}: the ciphertext or its header changed after it was sealed`,
      fix: `git checkout -- ${renderFixShellArg(input.at, SECRETS_FILE_PLACEHOLDER)}   # then confirm the restored file opens: x secrets show --json`,
      meta: { at: input.at },
    });
  }
}

/**
 * Decryption succeeded and the payload is not what a secrets file holds. Reachable two ways: an
 * `x secrets edit` buffer saved as something other than a flat object, and a value that is not a
 * non-empty string. Both are refused BEFORE sealing, so a file that opens always installs.
 */
export class SecretsPlaintextInvalidError extends UltimateError {
  constructor(input: { at: string; reason: string }) {
    super({
      code: 'X_SECRETS_PLAINTEXT_INVALID',
      cause: `the secrets for ${input.at} ${input.reason}`,
      fix: 'x secrets edit   # the buffer is one flat JSON object: {"SESSION_SECRET": "s3cr3t"} — env var names to non-empty strings',
      meta: { at: input.at },
    });
  }
}
