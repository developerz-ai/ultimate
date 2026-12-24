#!/usr/bin/env bun
// Enforce, on `x verify`'s `errors` step, that a method a `fix:` line calls exists on the object it
// names. `fix-prose` asks whether a line opens with something runnable and the CLI's own rule
// whether a cited command exists; `await db.notes.findById(id)` passed both and is a TypeError on
// the handle an app holds, as `ctx.tx(…)` was, on two codes, since the day they shipped.
//
// The objects are `lib/fix-receivers.ts`, one interface each, read from source with its `extends`
// followed (`lib/interface-members.ts`). Every framework fix line and every Fix cell of
// `wiki/Error-Codes*.md` is held to them. What it cannot see: a receiver with no row, a method name
// interpolated at run time, and the ARGUMENTS — `where({ id: ids })` runs and answers no row
// (`packages/entity/src/reread-fix.test.ts` runs those lines instead).
//
//   bun run scripts/fix-calls.ts [--json]

// why: Bun exposes no path-join primitive, and the scan reads every source file by its repo path.
import { join } from 'node:path';
import { staticFix } from '../packages/cli/src/error-contract';
import { createHelperResolver } from '../packages/cli/src/fix-imports';
import { scanFixSites } from '../packages/cli/src/fix-scan';
import { eachSourceFile, isGenerated, isTest } from '../packages/cli/src/source-files';
import { readFixCells } from './doc-fixes';
import { parseScriptArgs } from './lib/args';
import { ownerOfPage, readErrorCodePages } from './lib/error-code-pages';
import type { FixReceiver } from './lib/fix-receivers';
import { ANY_TABLE, FIX_RECEIVERS } from './lib/fix-receivers';
import type { InterfaceMembers } from './lib/interface-members';
import { interfaceMembers } from './lib/interface-members';
import type { Finding } from './lib/log';
import { report } from './lib/log';
import { repoRoot } from './lib/run';

const SCRIPT = 'fix-calls';
const TABLE_FILE = 'scripts/lib/fix-receivers.ts';

export interface FixLine {
  /** The repo path whose package the line speaks for: what a row's `under` is matched against. */
  readonly owner: string;
  /** The file it is in, and where. */
  readonly at: string;
  readonly line: number;
  readonly fix: string;
}

export interface FixCall {
  readonly receiver: string;
  readonly method: string;
}

const NAME = '[A-Za-z_$][\\w$]*';

/** One row's receiver, not as the tail of a longer path (`x.disk`) or word. */
const callOf = (receiver: string): RegExp =>
  new RegExp(
    `(?<![\\w$.>/-])${receiver === ANY_TABLE ? `db\\.(?:${NAME}|<[^<>\\s]*>)` : RegExp.escape(receiver)}\\.(${NAME})\\(`,
    'g',
  );

const CHAINED = new RegExp(`^\\s*\\.(${NAME})\\(`);

/** The index past the bracket that closes the one at `open`; the end when it never closes. */
function pastBracket(text: string, open: number): number {
  let depth = 0;
  for (let at = open; at < text.length; at += 1) {
    const ch = text[at] ?? '';
    if ('([{'.includes(ch)) depth += 1;
    else if (')]}'.includes(ch)) {
      depth -= 1;
      if (depth === 0) return at + 1;
    }
  }
  return text.length;
}

/**
 * The calls one fix line makes on `receiver`. A table's chain is followed call by call — each link
 * answers the builder again, so `db.posts.where(…).findById(…)` is the same mistake one call later.
 */
export function callsOn(receiver: string, line: string): readonly FixCall[] {
  const text = staticFix(line);
  const calls: FixCall[] = [];
  for (const match of text.matchAll(callOf(receiver))) {
    calls.push({ receiver, method: match[1] ?? '' });
    let at = receiver === ANY_TABLE ? match.index + match[0].length - 1 : text.length;
    while (at < text.length) {
      const next = pastBracket(text, at);
      const link = CHAINED.exec(text.slice(next));
      if (link === null) break;
      calls.push({ receiver, method: link[1] ?? '' });
      at = next + link[0].length - 1;
    }
  }
  return calls;
}

export interface ReceiverMembers extends InterfaceMembers {
  readonly row: FixReceiver;
}

const unknownFinding = (line: FixLine, call: FixCall, known: ReceiverMembers): Finding => {
  const [receiver, , file, name] = known.row;
  const at = `${line.at}:${String(line.line)}`;
  return {
    code: 'X_FIX_CALL_UNKNOWN',
    cause: `the fix at ${at} calls .${call.method}() on ${receiver}, and ${name} (${file}) has no ${call.method}: whoever pastes it gets a TypeError instead of the repair`,
    fix: `edit ${line.at}:${String(line.line)} — call one ${name} has (${[...known.members].sort().join(', ')}), then: bun run scripts/fix-calls.ts --json`,
    at,
  };
};

const unreadFinding = (known: ReceiverMembers): Finding => ({
  code: 'X_FIX_RECEIVER_UNREAD',
  cause: `${TABLE_FILE} says ${known.row[0]} is ${known.row[3]}, and ${known.unresolved.join(', ') || `${known.row[2]}#${known.row[3]}`} could not be read, so no fix line calling it was checked against the whole of it`,
  fix: `grep -rn "interface ${known.row[3]}" packages --include=*.ts   # point its row in ${TABLE_FILE} at the file that declares it, then: bun run scripts/fix-calls.ts --json`,
  at: TABLE_FILE,
});

/** Pure: every call of `lines` that names a method its receiver does not have. */
export function fixCallGaps(
  lines: readonly FixLine[],
  receivers: readonly ReceiverMembers[],
): readonly Finding[] {
  const unread = receivers.filter((one) => one.unresolved.length > 0 || one.members.size === 0);
  const readable = receivers.filter((one) => !unread.includes(one));
  return [
    ...unread.map(unreadFinding),
    ...lines.flatMap((line) =>
      readable
        .filter((one) => line.owner.startsWith(one.row[1]))
        .flatMap((one) =>
          callsOn(one.row[0], line.fix)
            .filter((call) => !one.members.has(call.method))
            .map((call) => unknownFinding(line, call, one)),
        ),
    ),
  ];
}

/** Every framework fix line, then every Fix cell, each owned by the package it speaks for. */
export async function fixLines(root: string): Promise<readonly FixLine[]> {
  const imports = createHelperResolver(root);
  const lines: FixLine[] = [];
  for await (const path of eachSourceFile(root)) {
    if (isTest(path) || isGenerated(path) || !path.startsWith('packages/')) continue;
    const source = await Bun.file(join(root, path)).text();
    for (const site of scanFixSites(source, path, await imports(path, source)).sites) {
      lines.push({ owner: path, at: path, line: site.line, fix: site.fix });
    }
  }
  for (const page of await readErrorCodePages(root)) {
    const owner = ownerOfPage(page.path);
    if (owner === undefined) continue;
    for (const cell of readFixCells(page.text)) {
      lines.push({
        owner: `packages/${owner}/`,
        at: page.path,
        line: cell.line,
        fix: cell.fix,
      });
    }
  }
  return lines;
}

export async function receiverMembers(root: string): Promise<readonly ReceiverMembers[]> {
  const read = async (path: string): Promise<string | undefined> => {
    const file = Bun.file(join(root, path));
    return (await file.exists()) ? await file.text() : undefined;
  };
  return Promise.all(
    FIX_RECEIVERS.map(async (row) => ({ row, ...(await interfaceMembers(read, row[2], row[3])) })),
  );
}

/** What this rule contributes to `x verify`'s `errors` step. */
export const fixCallFindings = async (root: string): Promise<readonly Finding[]> => {
  const [lines, receivers] = await Promise.all([fixLines(root), receiverMembers(root)]);
  return fixCallGaps(lines, receivers);
};

if (import.meta.main) {
  const args = parseScriptArgs(Bun.argv.slice(2));
  const findings = await fixCallFindings(repoRoot());
  report(
    {
      ok: findings.length === 0,
      script: SCRIPT,
      summary:
        findings.length === 0
          ? `every method a fix line calls exists on the object it names (${String(FIX_RECEIVERS.length)} objects)`
          : `${String(findings.length)} fix line(s) call a method their object does not have`,
      findings,
    },
    args.json,
  );
}
