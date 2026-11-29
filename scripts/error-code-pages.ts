#!/usr/bin/env bun
// Generate the index of `wiki/Error-Codes.md` from the owner pages (`wiki/Error-Codes-<owner>.md`)
// and refuse a committed index that has drifted from them, or a code row on a page its manifest
// owner does not hold, or a `## Moved codes` forward that no longer lands on the code.
//
// The reference was one 627 KB page of 1,358 rows under hand-picked theme headings; it is now one
// page per owner, and the index is the one place that lists every code. A hand-kept index would go
// stale on the first new code, so it is derived, and `--check` is the build error.
//
//   bun run scripts/error-code-pages.ts [--check | --write] [--json]

// why: Bun ships no path API; the root is joined with the host separator so Windows can open it.
import { join } from 'node:path';
import { flagBool, parseScriptArgs } from './lib/args';
import {
  INDEX_CLOSE,
  INDEX_OPEN,
  INDEX_WRITE,
  ownerName,
  renderIndex,
  withIndex,
} from './lib/error-code-index';
import type { ErrorCodePage } from './lib/error-code-pages';
import {
  codeRows,
  ERROR_CODE_INDEX,
  ownerOfPage,
  ownerPage,
  readErrorCodePages,
} from './lib/error-code-pages';
import type { Finding } from './lib/log';
import { report } from './lib/log';
import { repoRoot } from './lib/run';
import { siteAt } from './lib/site-at';

const SCRIPT = 'error-code-pages';
const WRITE = INDEX_WRITE;
const MANIFEST = 'framework.manifest.json';
const RESERVED_HEADING = '## Reserved codes';

export interface MisplacedRow {
  readonly code: string;
  /** `path:line`. */
  readonly at: string;
  readonly owner: string;
}

/**
 * Rows on a page their first code's manifest owner does not hold. On the index, only rows above
 * `## Reserved codes` count: the reserved table is the index's own and its codes have no owner.
 */
export function misplacedRows(
  pages: readonly ErrorCodePage[],
  owners: ReadonlyMap<string, string>,
): readonly MisplacedRow[] {
  return pages.flatMap((page) => {
    const pageOwner = ownerOfPage(page.path);
    const lines = page.text.split('\n');
    const reserved = lines.indexOf(RESERVED_HEADING);
    return codeRows(page.text).flatMap((row) => {
      const [code = ''] = row.codes;
      const owner = owners.get(code);
      if (owner === undefined || owner === pageOwner) return [];
      if (pageOwner === undefined && reserved !== -1 && row.line > reserved) return [];
      return [{ code, at: `${page.path}:${row.line}`, owner }];
    });
  });
}

/** The section of an owner page that forwards a code which moved package to its new page. */
const MOVED_HEADING = '## Moved codes';
/** `| X_CODE | [core](Error-Codes-core) |` — the code plain, as the index writes it: no row. */
const FORWARD =
  /^\|\s*(X_[A-Z0-9_]+)\s*\|\s*\[[^\]]*\]\(Error-Codes-([a-z0-9][a-z0-9-]*)\)\s*\|\s*$/;

export interface ForwardRow {
  readonly code: string;
  /** `path:line`. */
  readonly at: string;
  /** The owner page the line sends a reader to. */
  readonly to: string;
  /** The owner page the line is on. */
  readonly page: string;
}

/**
 * Every forwarding line under an owner page's `## Moved codes`: a code that left this page keeps
 * one, so a link saved from an earlier release still finds it. The index has no such section.
 */
export function forwardRows(pages: readonly ErrorCodePage[]): readonly ForwardRow[] {
  return pages.flatMap((page) => {
    const owner = ownerOfPage(page.path);
    const lines = page.text.split('\n');
    const start = lines.indexOf(MOVED_HEADING);
    if (owner === undefined || start === -1) return [];
    const found: ForwardRow[] = [];
    for (let at = start + 1; at < lines.length && !lines[at]?.startsWith('#'); at += 1) {
      const hit = FORWARD.exec(lines[at] ?? '');
      if (hit === null) continue;
      found.push({
        code: hit[1] ?? '',
        at: `${page.path}:${at + 1}`,
        to: hit[2] ?? '',
        page: owner,
      });
    }
    return found;
  });
}

/**
 * Forwards that no longer land: the manifest files the code under another owner than the line
 * names, or the page still holds the code's own row, so nothing moved.
 */
export function staleForwards(
  pages: readonly ErrorCodePage[],
  owners: ReadonlyMap<string, string>,
): readonly MisplacedRow[] {
  return forwardRows(pages).flatMap(({ code, at, to, page }) => {
    const owner = owners.get(code);
    if (owner === undefined) return [];
    const here = pages.find((one) => one.path === ownerPage(page))?.text ?? '';
    const stays = codeRows(here).some((row) => row.codes.includes(code));
    return owner === to && !stays ? [] : [{ code, at, owner }];
  });
}

/** Each declared code's owner, from the generated manifest; empty where there is none. */
async function manifestOwners(root: string): Promise<ReadonlyMap<string, string>> {
  const file = Bun.file(join(root, MANIFEST));
  if (!(await file.exists())) return new Map();
  const parsed: unknown = await file.json();
  const codes =
    typeof parsed === 'object' && parsed !== null && 'errorCodes' in parsed
      ? parsed.errorCodes
      : undefined;
  const owners = new Map<string, string>();
  if (!Array.isArray(codes)) return owners;
  for (const entry of codes as readonly unknown[]) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { code, owner } = entry as { code?: unknown; owner?: unknown };
    if (typeof code === 'string' && typeof owner === 'string') owners.set(code, owner);
  }
  return owners;
}

/** The index as the owner pages generate it, or `undefined` when it has no block to fill. */
export async function generatedIndex(root: string): Promise<string | undefined> {
  const pages = await readErrorCodePages(root);
  const index = pages.find((page) => page.path === ERROR_CODE_INDEX)?.text ?? '';
  return withIndex(index, renderIndex(pages));
}

export async function errorCodeIndexFindings(root: string): Promise<readonly Finding[]> {
  const pages = await readErrorCodePages(root);
  const index = pages.find((page) => page.path === ERROR_CODE_INDEX)?.text ?? '';
  const generated = withIndex(index, renderIndex(pages));
  const findings: Finding[] = [];
  if (generated === undefined) {
    findings.push({
      code: 'X_ERROR_CODE_INDEX_STALE',
      cause: `${ERROR_CODE_INDEX} has no ${INDEX_OPEN} … ${INDEX_CLOSE} block, so the index of every code has nowhere to be written`,
      fix: `grep -n '${RESERVED_HEADING}' ${ERROR_CODE_INDEX}   # above that heading put the two lines ${INDEX_OPEN} and ${INDEX_CLOSE}, then: ${WRITE}`,
      at: ERROR_CODE_INDEX,
    });
  } else if (generated !== index) {
    findings.push({
      code: 'X_ERROR_CODE_INDEX_STALE',
      cause: `${ERROR_CODE_INDEX}'s generated index does not match the rows of the ${pages.length - 1} owner pages it is generated from`,
      fix: WRITE,
      at: ERROR_CODE_INDEX,
    });
  }
  const owners = await manifestOwners(root);
  for (const row of misplacedRows(pages, owners)) {
    findings.push({
      code: 'X_ERROR_CODE_ROW_MISPLACED',
      cause: `${row.at} documents ${row.code}, which ${MANIFEST} says ${ownerName(row.owner)} owns, so a reader sent to wiki/Error-Codes-${row.owner}.md does not find it`,
      fix: `edit ${siteAt(row.at).path}:${siteAt(row.at).line} — move this row into wiki/Error-Codes-${row.owner}.md at its sorted place, then: ${WRITE}`,
      at: row.at,
    });
  }
  for (const row of staleForwards(pages, owners)) {
    const { path, line } = siteAt(row.at);
    findings.push({
      code: 'X_ERROR_CODE_ROW_MISPLACED',
      cause: `${row.at} forwards ${row.code} as moved, but ${MANIFEST} says ${ownerName(row.owner)} owns it, so the line must send a reader to wiki/Error-Codes-${row.owner}.md — and only from a page that no longer holds its row`,
      fix: `edit ${path}:${line} — point its link at Error-Codes-${row.owner}, or delete the line where the code's own row is still on this page, then: bun run scripts/error-code-pages.ts --json`,
      at: row.at,
    });
  }
  return findings;
}

if (import.meta.main) {
  const args = parseScriptArgs(Bun.argv.slice(2));
  const root = repoRoot();
  if (flagBool(args, 'write')) {
    const next = await generatedIndex(root);
    if (next !== undefined) await Bun.write(join(root, ERROR_CODE_INDEX), next);
  }
  const findings = await errorCodeIndexFindings(root);
  report(
    {
      ok: findings.length === 0,
      script: SCRIPT,
      summary:
        findings.length === 0
          ? `${ERROR_CODE_INDEX}'s index matches its owner pages, and every row is on its owner's page`
          : `${findings.length} finding(s) on the error-code pages`,
      findings,
    },
    args.json,
  );
}
