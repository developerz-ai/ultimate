// The superseded-workaround table: what an app wrote while the framework lacked something, the
// version that shipped the real thing, and the edit that retires the workaround. `x doctor` and
// `x upgrade` report each hit (`doctor-superseded.ts`); `scripts/changelog-check.ts` refuses a
// release note that retires a workaround this table does not hold.

import { HAND_ROLLED } from './superseded-hand-rolled';

/**
 * What to find, in a file `files` matches (any, when unset). `comment` is matched on comment text
 * only — a `//`, `/*` or `*` line, a `#` line in shell, TOML, YAML or a `bin/` script, any line of
 * markdown — and EVERY pattern must match one comment block: a workaround is recognised by the
 * note that names it. `near`, when set, must also stand in the code within `NEAR_LINES` of that
 * block: the note alone is stale prose, the note beside it is the workaround still in force.
 */
export interface CommentPattern {
  readonly comment: readonly RegExp[];
  readonly near?: RegExp;
  readonly files?: RegExp;
  /** Whether the file's code, read as `CodePattern.unless` is, gives the construct another use. */
  readonly unless?: (code: string) => boolean;
}

/**
 * The one exception to "the note names it": a construct that is the workaround by itself, whatever
 * its comments say — an advisory lock by hand, a patch on a framework package. Matched on code
 * only (never a comment, never markdown), once per file.
 */
export interface CodePattern {
  readonly code: RegExp;
  readonly files?: RegExp;
  /**
   * Whether the file's code (every line's code, joined; comments gone) makes it the real thing's
   * other side: an identity provider answering the discovery route is not a client by hand (#1805).
   */
  readonly unless?: (code: string) => boolean;
}

/**
 * A construct no one line shows: `script` reads the whole TypeScript file, comments and strings
 * included, and answers the index of the workaround in it. Once per file, as a `code` row.
 */
export interface ScriptPattern {
  readonly script: (text: string) => number | undefined;
  readonly files: RegExp;
}

export type WorkaroundPattern = CommentPattern | CodePattern | ScriptPattern;

export interface SupersededWorkaround {
  /** Stable, kebab-case: a CHANGELOG line names it (`retires the workaround \`<id>\``). */
  readonly id: string;
  readonly pattern: WorkaroundPattern;
  /** The framework version that shipped the replacement. */
  readonly shippedIn: string;
  /** What replaced it, as an author would search for it. */
  readonly replacement: string;
  /** Opens with the code or command to paste (the fix-prose rule). */
  readonly fix: string;
}

/** How far from its note the workaround's code may stand, in lines either way. */
export const NEAR_LINES = 8;

/** The rows a note names, the oldest first. `superseded-hand-rolled.ts` holds the rest. */
const NOTED: readonly SupersededWorkaround[] = [
  {
    // The scaffold itself wrote this until 30.0.0: "'ssr', not 'stream' … the framework has no hole
    // marker yet". Apps kept the comment and the mode after the marker shipped.
    id: 'ssr-until-hole',
    pattern: { comment: [/\bhole\s+marker\b/i], near: /\brender\s*:\s*['"]ssr['"]/ },
    shippedIn: '30.0.0',
    replacement: "<Hole> from '@ultimat3/render' on a render: 'stream' page",
    fix: "render: 'stream', with the slow read moved into <Hole fallback={<Skeleton />}>{() => read()}</Hole> (import { Hole } from '@ultimat3/render'); then delete the comment that waits for a hole marker",
  },
  {
    // `x token` exited `X_NOT_IMPLEMENTED` until 31.17.0; a key-minting script said so in its header.
    id: 'token-unimplemented',
    pattern: {
      comment: [
        // Present tense only, and never `x token grant`, which is still planned: a changelog line
        // saying the command "exited X_NOT_IMPLEMENTED" is history, not a workaround. The gap stops at the
        // next `x token`: that one starts its own match, and a scan past it is quadratic.
        /\bx token`?(?! grant)\s+(?:\w+\s+){0,3}?(?:is|isn't|still|remains)\s+(?:not (?:yet )?(?:implemented|shipped|available)|unimplemented|planned|a stub)\b|\bx token`?(?! grant)(?:(?!\bx token)[^.])*\bexits\s+`?X_NOT_IMPLEMENTED/i,
      ],
    },
    shippedIn: '31.17.0',
    replacement: 'x token create | list | revoke',
    fix: 'x token create --scopes posts:read --json   # mints the key with exact scopes; delete the note, and the script it stood in for',
  },
  {
    // A gaps note saying the gate cannot run one step: `--only` shipped with the gate in 22.0.0.
    id: 'verify-no-only',
    pattern: {
      comment: [
        // The claim about the gate, never a fixture or a step that merely runs without the flag.
        /\b(?:verify|gate)`?\s+(?:has|have|takes|offers|supports)\s+no\s+`?--only\b|`--only`\s+(?:flag\s+)?(?:does not exist|doesn't exist|is missing|is not supported|isn't supported)/i,
      ],
    },
    shippedIn: '22.0.0',
    replacement: 'x verify --only <step>',
    fix: 'x verify --only lint --json   # runs one step; delete the note that says the gate cannot',
  },
  {
    // A hand-written TLS terminator or relay in front of `x dev` for a LAN or a secure origin.
    id: 'dev-no-tls',
    pattern: {
      comment: [
        // One sentence, a few words apart: `x dev`, then a whole-word negation, then what it lacks.
        // "Start it with `x dev`. In production nothing terminates TLS" is two sentences.
        /\bx dev`?\s+(?:[^\s.]+\s+){0,3}?\b(?:no|lacks|does not|doesn't|cannot|can't|won't)\s+(?:[^\s.]+\s+){0,3}?`?(?:tls|https|--tls|--host|ipv6)\b/i,
      ],
    },
    shippedIn: '31.27.0',
    replacement: 'x dev --host <address> --tls',
    fix: 'x dev --host 0.0.0.0 --tls   # serves https on the LAN with a cached local certificate; delete the terminator or relay the note describes',
  },
];

export const SUPERSEDED_WORKAROUNDS: readonly SupersededWorkaround[] = [...NOTED, ...HAND_ROLLED];
