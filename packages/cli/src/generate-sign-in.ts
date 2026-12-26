// `x g sign-in --password | --oidc <provider>`: the shape's files written through the one writer
// (`writeFiles` — a second run conflicts and writes nothing), then the edits outside them: the
// actions listed in the API index, `app.config.ts`'s `signInPath` and env keys, and — for OIDC —
// the authenticator swap that drops `x new`'s development viewer, only over `x new`'s own files.

import { errorDocsUrl, stringField } from '@ultimat3/core';
import { indexBindingFindings } from './api-registration';
import { generateSpec } from './cmd-generate-spec';
import type { CommandContext } from './command';
import { invocationOf } from './command';
import { EXERCISE_FILE, exerciseWithEntries, signInExerciseEntries } from './exercise-registration';
import { localiseCatalogs, namedOrAppLocales } from './generate-catalog-locales';
import { appDisk, plannedDisk } from './generate-disk';
import { generate } from './generate-files';
import { followUpEdits } from './generate-follow-ups';
import { formatWritten } from './generate-format-written';
import { APP_CONFIG, type SignInEnvKey, signInConfigEdit } from './generate-sign-in-config';
import { appManifestIfAny, existingArtifacts } from './generate-sign-in-manifest';
import { readSignInMode, type SignInMode, signInLabel } from './generate-sign-in-mode';
import { runsSignInSeed, signInNext } from './generate-sign-in-next';
import { rebaseSignInRuntime } from './generate-sign-in-runtime';
import { planWrites, writeFiles } from './generate-write';
import { resolveDbModule } from './handle-registration';
import { resolveCatalogModule } from './i18n-audit';
import { reproducedFlags } from './invocation-flags';
import { msg } from './messages';
import type { CommandResult, Finding } from './output';
import { fixForReader } from './output-findings';
import { flagBool, flagList } from './parse';
import { onlyRestyled } from './source-layout';
import { names, resolveLocales } from './templates';
import { authFiles } from './templates/scaffold-auth';
import { DEV_ACTOR_FILES, signedInAuthenticatorFiles } from './templates/sign-in-authenticator';
import { oidcEnvPrefix } from './templates/sign-in-oidc';
import { OIDC_RUNTIME_ROUTES } from './templates/sign-in-runtime';
import {
  SIGN_IN_EMAIL,
  SIGN_IN_PASSWORD,
  SIGN_IN_SEED_FILE,
  signInSeedFiles,
} from './templates/sign-in-seed';
import { SIGN_IN_PATH } from './templates/sign-in-shared';

/** The env keys an OIDC sign-in adds to `envSchema`; `SESSION_SECRET` and `APP_URL` exist already. */
export const oidcEnvKeys = (provider: string): readonly SignInEnvKey[] => {
  const prefix = oidcEnvPrefix(provider);
  return [
    { key: `${prefix}_ISSUER`, type: 'url', description: `The ${provider} OpenID Connect issuer.` },
    { key: `${prefix}_CLIENT_ID`, description: `The client id ${provider} issued this app.` },
    {
      key: `${prefix}_CLIENT_SECRET`,
      secret: true,
      description: `The client secret ${provider} issued this app.`,
    },
  ];
};

/**
 * The app's slug, as `x new` named it: the root `package.json`'s `name`. A manifest that does not
 * parse names nothing, which is the conservative answer: no scaffold to compare against, so every
 * file on disk reads as edited and the swap becomes a finding rather than a throw.
 */
export async function appName(root: string): Promise<string | undefined> {
  const text = await appDisk(root).read('package.json');
  if (text === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  return stringField(parsed, 'name');
}

export interface AuthenticatorSwap {
  /** The files written over `x new`'s, and the ones deleted, when every one was still `x new`'s. */
  readonly replace: readonly { readonly path: string; readonly contents: string }[];
  readonly remove: readonly string[];
  readonly findings: readonly Finding[];
}

/** Whether `x new`'s authenticator and development viewer are on disk as it wrote them. */
export async function planAuthenticatorSwap(root: string): Promise<AuthenticatorSwap> {
  const name = await appName(root);
  const scaffold = new Map(
    name === undefined ? [] : authFiles(names(name)).map((file) => [file.path, file.contents]),
  );
  const swapped = signedInAuthenticatorFiles();
  const paths = [...swapped.map((file) => file.path), ...DEV_ACTOR_FILES];
  const disk = appDisk(root);
  const edited: string[] = [];
  for (const path of paths) {
    const now = await disk.read(path);
    // By its program, never its bytes: an app's formatter restyles `x new`'s files on its first run.
    const wrote = scaffold.get(path);
    if (now !== undefined && !(typeof wrote === 'string' && onlyRestyled(now, wrote))) {
      edited.push(path);
    }
  }
  if (edited.length > 0) {
    return {
      replace: [],
      remove: [],
      findings: [
        {
          code: 'X_GENERATE_CONFLICT',
          cause: `${edited.join(', ')} ${edited.length === 1 ? 'is' : 'are'} no longer what x new wrote, so the development viewer was left in place rather than overwritten`,
          fix: 'rm apps/web/app/auth/dev-actor.ts apps/web/app/auth/dev-actor.test.ts   # then answer null in apps/web/app/auth/authenticator.ts where it called devAuthenticate(request)',
          docs: errorDocsUrl('X_GENERATE_CONFLICT'),
          at: edited[0] ?? '',
        },
      ],
    };
  }
  return {
    replace: swapped.map((file) => ({ path: file.path, contents: String(file.contents) })),
    remove: [...DEV_ACTOR_FILES],
    findings: [],
  };
}

export async function runSignIn(ctx: CommandContext, root: string): Promise<CommandResult> {
  const mode: SignInMode = readSignInMode(ctx.args);
  const label = signInLabel(mode);
  const catalogModule = await resolveCatalogModule(root);
  const dbModule = await resolveDbModule(root);
  // Every catalog the app keeps, as every other generator seeds them: `en` alone renders ⟦key⟧
  // for a reader of any other locale the app ships.
  const locales = resolveLocales(await namedOrAppLocales(root, flagList(ctx.args, 'locales')));
  const generated = await localiseCatalogs(
    root,
    generate({
      kind: 'sign-in',
      name: label,
      signIn: mode,
      locales,
      ...(catalogModule === undefined ? {} : { catalogModule }),
    }),
  );
  const flags = reproducedFlags(generateSpec, ctx.args);
  const invocation = [invocationOf(ctx, 'g'), 'sign-in', ...flags].join(' ');
  // `runtime.ts` is the file every app edits: the sign-in delta is spliced into the author's copy.
  const runtime = await rebaseSignInRuntime(
    appDisk(root),
    generated,
    mode.kind === 'oidc' ? OIDC_RUNTIME_ROUTES : undefined,
    invocation,
  );
  // `x db seed` reads packages, so an app with no `packages/db` has nowhere to be handed a seed.
  const seeds = new Set(dbModule === undefined ? signInSeedFiles().map((file) => file.path) : []);
  const files = runtime.files.filter((file) => !seeds.has(file.path));
  const force = flagBool(ctx.args, 'force');
  const swap =
    mode.kind === 'oidc'
      ? await planAuthenticatorSwap(root)
      : { replace: [], remove: [], findings: [] };
  const configSource = await appDisk(root).read(APP_CONFIG);
  const config = signInConfigEdit(
    configSource ?? '',
    SIGN_IN_PATH,
    mode.kind === 'oidc' ? oidcEnvKeys(mode.provider) : [],
  );
  // An app with no `app.config.ts` has no `signInPath` to declare: nothing to edit, nothing owed.
  const configFindings = configSource === undefined ? [] : config.findings;
  const configEdited = configSource !== undefined && config.contents !== configSource;
  // The three actions are listed in the API index under their file names, so an app already
  // binding `createSession` there is refused before anything lands — `cmd-generate.ts`'s preflight.
  const bindings = [
    ...runtime.refusals,
    ...(await indexBindingFindings(
      root,
      files.map((file) => file.path),
      `${invocation}   # after renaming what apps/web/api/index.ts already binds under that name`,
    )),
  ];

  // The pass's half: what the written actions cannot run as generated, turned off with a reason.
  const exerciseSource = await appDisk(root).read(EXERCISE_FILE);
  const exerciseContents = exerciseWithEntries(
    exerciseSource,
    signInExerciseEntries(files.map((file) => file.path)),
  );
  const exerciseEdited = exerciseContents !== exerciseSource;

  if (flagBool(ctx.args, 'dry-run')) {
    const plan = await planWrites(root, files, force, invocation, label);
    const planned = new Map(
      files.flatMap((file) =>
        plan.written.includes(file.path) && typeof file.contents === 'string'
          ? [[file.path, file.contents] as const]
          : [],
      ),
    );
    const refused = [...plan.conflicts, ...bindings];
    const follow =
      refused.length > 0
        ? { edited: [], findings: [] }
        : await followUpEdits(root, plan.written, dbModule, plannedDisk(root, planned));
    const findings = [...refused, ...follow.findings, ...swap.findings, ...configFindings];
    const touched =
      refused.length > 0
        ? []
        : [
            ...new Set([
              ...plan.written,
              ...follow.edited,
              ...swap.replace.map((file) => file.path),
              ...(configEdited ? [APP_CONFIG] : []),
              ...(exerciseEdited ? [EXERCISE_FILE] : []),
            ]),
          ];
    const removed = refused.length > 0 ? [] : [...swap.remove];
    return {
      ok: findings.length === 0,
      command: 'g',
      summary: msg('cli.generate.planned', { count: touched.length, kind: 'sign-in', name: label }),
      data: {
        files: touched,
        removed,
        // What a real run re-projects after it writes, named as `x g`'s other dry runs name them.
        ...(touched.length === 0 ? {} : { refreshes: [...(await existingArtifacts(root))] }),
        dryRun: true,
      },
      lines: fileLines(touched, removed),
      findings,
    };
  }

  const report =
    bindings.length > 0
      ? { written: [], conflicts: bindings }
      : await writeFiles(root, files, force, invocation, label);
  if (report.conflicts.length > 0) {
    return {
      ok: false,
      command: 'g',
      summary: msg('cli.generate.wrote', { count: 0, kind: 'sign-in', name: label }),
      data: { files: [] },
      findings: report.conflicts,
    };
  }
  const disk = appDisk(root);
  for (const file of swap.replace) await disk.write(file.path, file.contents);
  for (const path of swap.remove) {
    const file = Bun.file(`${root}/${path}`);
    if (await file.exists()) await file.delete();
  }
  if (configEdited) await disk.write(APP_CONFIG, config.contents);
  if (exerciseEdited) await disk.write(EXERCISE_FILE, exerciseContents);
  const follow = await followUpEdits(root, report.written, dbModule, disk);
  await formatWritten(root, report.written, ctx.runner);
  const refreshed = await appManifestIfAny(root);
  const written = [
    ...new Set([
      ...report.written,
      ...swap.replace.map((file) => file.path),
      ...(configEdited ? [APP_CONFIG] : []),
      ...(exerciseEdited ? [EXERCISE_FILE] : []),
      ...follow.edited,
      ...refreshed.written,
    ]),
  ];
  const findings = [...follow.findings, ...swap.findings, ...configFindings, ...refreshed.findings];
  const wrote = { count: written.length, kind: 'sign-in', name: label };
  // Named only over a clean run, as `x g resource` does: a finding's own `fix:` comes first. And only
  // by the run that wrote the seed: `--oidc` writes none, whatever seed of that name is there. And
  // only where the seed runs: with nobody written, no step ends signed in.
  const seeded = report.written.includes(SIGN_IN_SEED_FILE) && runsSignInSeed(ctx.env);
  const next = findings.length === 0 && seeded ? await signInNext(root, ctx.env) : undefined;
  const steps = (next?.steps ?? []).map((step) => fixForReader(step, ctx.reader));
  const person = { email: SIGN_IN_EMAIL, password: SIGN_IN_PASSWORD };
  return {
    ok: findings.length === 0,
    command: 'g',
    summary:
      next === undefined
        ? msg('cli.generate.wrote', wrote)
        : msg('cli.generate.signInNext', {
            ...wrote,
            ...person,
            next: steps.join(' && '),
            url: next.url,
          }),
    data: {
      files: written,
      removed: [...swap.remove],
      // The pair is the seed's to give, where it answers `inserted: 1`: an address that had an account
      // is skipped, and signs in with the password it has.
      ...(next === undefined ? {} : { next: steps, signIn: { url: next.url, ifInserted: person } }),
    },
    lines: fileLines(written, swap.remove),
    findings,
  };
}

/** One `+` line per file written, then one `-` per file deleted: a deletion is never "added". */
const fileLines = (added: readonly string[], removed: readonly string[]): readonly string[] => [
  ...added.map((path) => msg('cli.file.added', { path })),
  ...removed.map((path) => msg('cli.file.removed', { path })),
];
