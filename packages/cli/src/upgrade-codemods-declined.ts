// `codemodsDeclined` in `x.verify.json`: a codemod's change the app decided not to take, with the
// reason, settled (#1771). One row per file, each holding the OFFER it declined
// (`upgrade-codemods-offer.ts`): the same change is never written or owed again, a moved one is.

import { isJsonObject } from '@ultimat3/core';
import { CODEMODS } from './codemods';
import type { Codemod, CodemodApp, CodemodSkip } from './codemods/codemod';
import { pendingCodemods, runCodemods } from './codemods/engine';
import { fsCodemodApp } from './codemods/engine-fs';
import { offerOf } from './upgrade-codemods-offer';
import { parseJson } from './upgrade-registry';
import { VERIFY_FLOOR_FILE } from './verify-floor';

/** The key, named once: the reader, the `--decline` writer and every message quote it. */
export const CODEMODS_DECLINED_FIELD = 'codemodsDeclined';

export interface DeclinedRow {
  readonly codemod: string;
  /** App-root-relative, posix: the file the codemod would change. */
  readonly path: string;
  /** `offerOf` the change declined. */
  readonly offer: string;
  readonly why: string;
}

/**
 * App-root-relative and posix: no leading `/`, no `..` segment, no NUL. A dotfile (`.bun-version`)
 * is a path like any other.
 */
const isAppPath = (path: string): boolean =>
  !path.startsWith('/') && !path.includes('\0') && !path.split('/').includes('..');

/** The rows of an `x.verify.json`'s text, and what is wrong with the ones it refused. */
export function readDeclined(text: string | undefined): {
  readonly rows: readonly DeclinedRow[];
  readonly problems: readonly string[];
} {
  const payload = text === undefined ? undefined : parseJson(text);
  const raw = isJsonObject(payload) ? payload[CODEMODS_DECLINED_FIELD] : undefined;
  if (raw === undefined) return { rows: [], problems: [] };
  if (!Array.isArray(raw)) {
    return { rows: [], problems: [`"${CODEMODS_DECLINED_FIELD}" is not an array of rows`] };
  }
  const rows: DeclinedRow[] = [];
  const problems: string[] = [];
  raw.forEach((row: unknown, index) => {
    const field = (name: string): string =>
      isJsonObject(row) && typeof row[name] === 'string' ? row[name].trim() : '';
    const read = { codemod: field('codemod'), path: field('path'), offer: field('offer') };
    if (Object.values(read).includes('') || field('why') === '' || !isAppPath(read.path)) {
      problems.push(
        `"${CODEMODS_DECLINED_FIELD}"[${String(index)}] is not { "codemod", "path", "offer", "why" }, each a non-empty string and path app-root-relative`,
      );
    } else rows.push({ ...read, why: field('why') });
  });
  return { rows, problems };
}

/** The app's rows, read from its `x.verify.json`: none when it has no file. */
export const declinedIn = async (app: CodemodApp): Promise<readonly DeclinedRow[]> =>
  readDeclined(await app.read(VERIFY_FLOOR_FILE)).rows;

/** Writes to `held` paths kept aside while the codemod runs; every other call reaches `app`. */
function holding(app: CodemodApp, held: (path: string) => boolean) {
  const kept = new Map<string, string | null>();
  /** The file each new path was moved from, whose line ending `release` hands on. */
  const origin = new Map<string, string>();
  const read = async (path: string): Promise<string | undefined> =>
    kept.has(path) ? (kept.get(path) ?? undefined) : app.read(path);
  const view: CodemodApp = {
    root: app.root,
    read,
    exists: async (path) => (await read(path)) !== undefined,
    write: async (path, source, like) => {
      if (like !== undefined) origin.set(path, like);
      if (held(path)) kept.set(path, source);
      else await app.write(path, source, like);
    },
    remove: async (path) => {
      if (held(path)) kept.set(path, null);
      else await app.remove(path);
    },
    glob: async (pattern) => {
      const glob = new Bun.Glob(pattern);
      const paths = new Set(await app.glob(pattern));
      for (const [path, text] of kept) {
        if (!glob.match(path)) continue;
        if (text === null) paths.delete(path);
        else paths.add(path);
      }
      return [...paths].sort();
    },
    ...(app.stored === undefined ? {} : { stored: app.stored }),
  };
  /** Puts one held path's final state through to `app`. */
  const release = (path: string, text: string | null): Promise<void> =>
    text === null ? app.remove(path) : app.write(path, text, origin.get(path));
  return { view, kept, release };
}

/**
 * `codemod`, held back whole when a row declines every file it would change, at the offer it would
 * make: one codemod's files are one change (a move and its importers), so a file the decline never
 * saw, or an offer that moved, puts the whole codemod back — never half of it.
 */
function declinedBy(codemod: Codemod, rows: readonly DeclinedRow[]): Codemod {
  const mine = rows.filter((row) => row.codemod === codemod.id);
  if (mine.length === 0) return codemod;
  return {
    ...codemod,
    async run(app) {
      const { view, kept, release } = holding(app, () => true);
      const result = await codemod.run(view);
      const changes: { path: string; text: string | null; row: DeclinedRow | undefined }[] = [];
      for (const [path, text] of kept) {
        const before = await app.read(path);
        if ((text ?? undefined) === before) continue;
        const offer = offerOf(before, text ?? undefined);
        changes.push({
          path,
          text,
          row: mine.find((one) => one.path === path && one.offer === offer),
        });
      }
      if (changes.length === 0 || changes.some((change) => change.row === undefined)) {
        for (const { path, text } of changes) await release(path, text);
        return result;
      }
      const skipped: CodemodSkip[] = changes.map(({ path, row }) => ({
        path,
        reason: `declined in ${VERIFY_FLOOR_FILE} "${CODEMODS_DECLINED_FIELD}": ${row?.why ?? ''}`,
      }));
      return { changed: [], skipped: [...result.skipped, ...skipped] };
    },
  };
}

/** Every codemod with the app's declines applied: what each caller of the engine runs. */
export const declining = (
  codemods: readonly Codemod[],
  rows: readonly DeclinedRow[],
): readonly Codemod[] => codemods.map((codemod) => declinedBy(codemod, rows));

/** This CLI's list with the declines of the app at `root`: `x doctor`'s and a hop's one input. */
export const declinedCodemods = async (root: string): Promise<readonly Codemod[]> =>
  declining(CODEMODS, await declinedIn(fsCodemodApp(root)));

/**
 * The files codemod `id` would change in a dry run of the list up to it (the earlier ones first,
 * as a hop runs them), each with the offer a row declines. Writes nothing.
 */
export async function offersOf(
  app: CodemodApp,
  codemods: readonly Codemod[],
  id: string,
  to: string,
): Promise<readonly { readonly path: string; readonly offer: string }[]> {
  const offers: { path: string; offer: string }[] = [];
  const recorded = codemods.map((codemod): Codemod => {
    if (codemod.id !== id) return codemod;
    return {
      ...codemod,
      async run(staged) {
        const { view, kept, release } = holding(staged, () => true);
        const result = await codemod.run(view);
        for (const [path, text] of kept) {
          const before = await staged.read(path);
          if ((text ?? undefined) !== before)
            offers.push({ path, offer: offerOf(before, text ?? undefined) });
          await release(path, text);
        }
        return result;
      },
    };
  });
  // The ones a hop runs before it, then it: nothing after it can move what it offers.
  const order = pendingCodemods(recorded, '0.0.0', to);
  const through = order.slice(0, order.findIndex((codemod) => codemod.id === id) + 1);
  await runCodemods({ app, codemods: through, from: '0.0.0', to, dryRun: true });
  return offers.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
