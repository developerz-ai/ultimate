// `codemodsDeclined` in `x.verify.json`: a codemod's change to one file the app decided not to take,
// with the reason, settled (#1771). The row holds the OFFER it declined — the lines the change adds
// and removes — so the same change is never written or owed again, and a moved template is.

import { isJsonObject } from '@ultimat3/core';
import { CODEMODS } from './codemods';
import type { Codemod, CodemodApp, CodemodSkip } from './codemods/codemod';
import { runCodemods } from './codemods/engine';
import { fsCodemodApp } from './codemods/engine-fs';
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

const OFFER_LENGTH = 16;

/** A line as a formatter may leave it: runs of whitespace are one space, the ends trimmed. */
const settled = (line: string): string => line.replace(/\s+/g, ' ').trim();

/** Each line's count: removed lines minus added ones cancel, so moving text is no change. */
const counted = (text: string | undefined): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const line of (text ?? '').split('\n').map(settled)) {
    if (line !== '') counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return counts;
};

const beyond = (a: Map<string, number>, b: Map<string, number>): readonly string[] =>
  [...a]
    .flatMap(([line, n]) => Array<string>(Math.max(0, n - (b.get(line) ?? 0))).fill(line))
    .sort();

/**
 * The change as the lines it adds and removes, whitespace-settled, hashed. An edit elsewhere in
 * the file, or a formatter, leaves it as it was; a template that moved does not.
 */
export function offerOf(before: string | undefined, after: string | undefined): string {
  const [was, now] = [counted(before), counted(after)];
  const change = JSON.stringify({ added: beyond(now, was), removed: beyond(was, now) });
  return new Bun.CryptoHasher('sha256').update(change).digest('hex').slice(0, OFFER_LENGTH);
}

const PATH = /^[^/.][^\0]*$/;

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
    if (Object.values(read).includes('') || field('why') === '' || !PATH.test(read.path)) {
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
  const read = async (path: string): Promise<string | undefined> =>
    kept.has(path) ? (kept.get(path) ?? undefined) : app.read(path);
  const view: CodemodApp = {
    root: app.root,
    read,
    exists: async (path) => (await read(path)) !== undefined,
    write: async (path, source) => {
      if (held(path)) kept.set(path, source);
      else await app.write(path, source);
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
  };
  return { view, kept };
}

/** Puts one held path's final state through to `app`. */
const release = (app: CodemodApp, path: string, text: string | null): Promise<void> =>
  text === null ? app.remove(path) : app.write(path, text);

/** `codemod`, with every change a row declines held back and said as skipped instead. */
function declinedBy(codemod: Codemod, rows: readonly DeclinedRow[]): Codemod {
  const mine = rows.filter((row) => row.codemod === codemod.id);
  if (mine.length === 0) return codemod;
  const paths = new Set(mine.map((row) => row.path));
  return {
    ...codemod,
    async run(app) {
      const { view, kept } = holding(app, (path) => paths.has(path));
      const result = await codemod.run(view);
      const skipped: CodemodSkip[] = [...result.skipped];
      const declined = new Set<string>();
      for (const [path, text] of kept) {
        const before = await app.read(path);
        const offer = offerOf(before, text ?? undefined);
        const row = mine.find((one) => one.path === path && one.offer === offer);
        if (row === undefined || (text ?? undefined) === before) {
          await release(app, path, text);
          continue;
        }
        declined.add(path);
        skipped.push({
          path,
          reason: `declined in ${VERIFY_FLOOR_FILE} "${CODEMODS_DECLINED_FIELD}": ${row.why}`,
        });
      }
      return { changed: result.changed.filter((path) => !declined.has(path)), skipped };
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
 * The files codemod `id` would change in a dry run of the whole list up to `to` (the others first,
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
        const { view, kept } = holding(staged, () => true);
        const result = await codemod.run(view);
        for (const [path, text] of kept) {
          const before = await staged.read(path);
          if ((text ?? undefined) !== before)
            offers.push({ path, offer: offerOf(before, text ?? undefined) });
          await release(staged, path, text);
        }
        return result;
      },
    };
  });
  await runCodemods({ app, codemods: recorded, from: '0.0.0', to, dryRun: true });
  return offers.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
