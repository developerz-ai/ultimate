// The `motion-reduced` guard `x new` ships, REPORT ONLY: a moved box, a scroll-driven animation and
// `@view-transition` play only inside `(prefers-reduced-motion: no-preference)` — the three the
// reset's 0.01ms durations cannot still. Promoted from two apps' copies.

import { guardCode } from './guard';
import { motionReducedTest } from './guard-motion-reduced-test';
import type { GeneratedFile } from './naming';

/** Derived from the guard's name, never a literal: an `X_*` literal here is a FRAMEWORK code. */
const NAME = 'motion-reduced';
const CODE = guardCode(NAME);

const source =
  (): string => `// motion-reduced: motion plays only for a reader who has not asked for less of it.
// \`x verify\` discovers every file in \`guards/\` and runs its \`guard\` inside the \`boundaries\`
// step — nothing registers this file, so nothing can forget to. A shipped.json "off" row drops it.
//
// Why: \`@ultimat3/ui\`'s reset answers \`prefers-reduced-motion: reduce\` with 0.01ms durations,
// enough for a cross-fade and NOT for three things — a moved box (its transform still lands), a
// scroll-driven animation (its progress is the scroll, not a duration) and \`@view-transition\` (it
// runs on \`::view-transition-*\`, which the reset never matches). So, outside a block that only
// plays for \`(prefers-reduced-motion: no-preference)\` (or \`not (… reduce)\`, or an
// \`@include <ns>.enabled { … }\` mixin wrapping that query): an \`animation\` applying keyframes that
// move something (keyframes that only fade pass; ones this scan cannot see are assumed to move),
// any \`animation-timeline\`, a \`transition\` naming transform/translate/rotate/scale/offset, and
// \`@view-transition\`. \`transition: all\` is \`animated-layout-property\`'s finding, not this one's.
// Read: \`{apps,packages}/**/*.scss\`. REPORT ONLY (\`severity: 'warning'\`): listed, never red.

import type { Finding, Guard, GuardSources } from '@ultimat3/cli';

/** The app owns the codes its own conventions raise — this one is named for the guard. */
const CODE = '${CODE}';

export interface StyleFile {
  /** App-root-relative POSIX path, so the finding names the file an author opens. */
  readonly path: string;
  readonly scss: string;
}

/** A block prelude that only plays for a reader who has not asked for less motion. */
const AWARE_PRELUDE =
  /prefers-reduced-motion\\s*:\\s*no-preference|not\\s*\\(\\s*prefers-reduced-motion\\s*:\\s*reduce\\s*\\)|@include\\s+(?:[\\w-]+\\.)?enabled\\b/i;

/** Properties that change what a reader sees without moving anything. */
const STILL = new Set([
  'opacity',
  'color',
  'background-color',
  'border-color',
  'outline-color',
  'fill',
  'stroke',
  'visibility',
]);

/** The transition targets that move a box. Layout properties are the layout guard's. */
const MOVES = /^(?:transform|translate|rotate|scale|offset(?:-[\\w-]+)?)$/;

/** Words an \`animation\` shorthand carries that never name keyframes. */
const ANIMATION_KEYWORDS = new Set([
  'none',
  'initial',
  'inherit',
  'unset',
  'revert',
  'ease',
  'ease-in',
  'ease-out',
  'ease-in-out',
  'linear',
  'step-start',
  'step-end',
  'infinite',
  'normal',
  'reverse',
  'alternate',
  'alternate-reverse',
  'forwards',
  'backwards',
  'both',
  'running',
  'paused',
]);

/** Same set for a \`transition\` part, whose one other identifier is the property it animates. */
const TIMING = new Set([...ANIMATION_KEYWORDS, 'allow-discrete']);

const MOTION_DECLARATION =
  /(?<![\\w.$@#-])(animation|animation-name|animation-timeline|transition|transition-property)\\s*:\\s*([^;{}]*)([;{}])/dgi;

const spaces = (match: string): string => match.replaceAll(/[^\\n]/g, ' ');

/**
 * Comments, string bodies and \`#{…}\` interpolations blanked IN PLACE, so the braces in
 * \`--duration-#{$name}\` or \`content: '{'\` never open a block, and a reported line number still
 * points at the source line. \`//\` is no comment after a \`:\`, a word or a quote — \`url(https://…)\`.
 */
export function blank(scss: string): string {
  return scss
    .replaceAll(/\\/\\*[\\s\\S]*?\\*\\/|(?<![:\\w'"\`])\\/\\/[^\\n]*/g, spaces)
    .replaceAll(/'[^'\\n]*'|"[^"\\n]*"/g, (match) => \`'\${' '.repeat(match.length - 2)}'\`)
    .replaceAll(/#\\{[^{}]*\\}/g, spaces);
}

/** Index → 1-based line, by a binary search over the line starts: one pass per sheet, not per finding. */
function lineIndex(text: string): (index: number) => number {
  const starts = [0];
  for (let at = text.indexOf('\\n'); at !== -1; at = text.indexOf('\\n', at + 1)) starts.push(at + 1);
  return (index) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if ((starts[mid] ?? 0) <= index) low = mid;
      else high = mid - 1;
    }
    return low + 1;
  };
}

/**
 * Whether a block prelude only plays for a reader who has not asked for less motion. A media query
 * list is an OR: \`(no-preference), (min-width: 60rem)\` plays wide for a reduced-motion reader too,
 * and so does a level-4 \`or\` inside one alternative.
 */
function awarePrelude(prelude: string): boolean {
  if (!/^@media\\b/i.test(prelude)) return AWARE_PRELUDE.test(prelude);
  const alternatives: string[] = [];
  let current = '';
  let depth = 0;
  for (const ch of prelude.slice('@media'.length)) {
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) {
      alternatives.push(current);
      current = '';
    } else current += ch;
  }
  // \`… or (min-width: 60rem)\` plays for a reduced-motion reader too: an \`or\` is not understood.
  return [...alternatives, current].every(
    (alternative) => AWARE_PRELUDE.test(alternative) && !/\\bor\\b/i.test(alternative),
  );
}

interface Block {
  readonly prelude: string;
  readonly open: number;
  close: number;
  readonly aware: boolean;
  readonly keyframes: string | null;
}

/** A keyframes prelude: its bare name, or the blanked body of a quoted one (\`@keyframes "fade"\`). */
const KEYFRAMES = /^\\s*@(?:-webkit-)?keyframes\\s+(?:([\\w-]+)|'( +)')/di;

/**
 * Every \`{ … }\` with its prelude, and whether it (or an ancestor) is reduced-motion-aware. \`raw\`
 * is the sheet before blanking, the same length: only it holds a quoted keyframes name.
 */
function blocksOf(text: string, raw: string): readonly Block[] {
  const blocks: Block[] = [];
  const stack: Block[] = [];
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === '{') {
      const prelude = text.slice(start, index).trim();
      const parent = stack.at(-1);
      const head = KEYFRAMES.exec(text.slice(start, index));
      const [from, to] = head?.indices?.[2] ?? [0, 0];
      const keyframes = head === null ? null : (head[1] ?? raw.slice(start + from, start + to));
      const block: Block = {
        prelude,
        open: index,
        close: text.length,
        aware: (parent?.aware ?? false) || awarePrelude(prelude),
        keyframes,
      };
      blocks.push(block);
      stack.push(block);
      start = index + 1;
    } else if (ch === '}') {
      const block = stack.pop();
      if (block !== undefined) block.close = index;
      start = index + 1;
    } else if (ch === ';') {
      start = index + 1;
    }
  }
  return blocks;
}

/**
 * The innermost block holding an index, asked in rising index order: blocks and declarations are
 * walked together, so a sheet of n rules costs n steps, never n per declaration.
 */
function blockSweep(blocks: readonly Block[]): (index: number) => Block | undefined {
  const open: Block[] = [];
  let next = 0;
  return (index) => {
    for (
      let block = blocks[next];
      block !== undefined && block.open <= index;
      block = blocks[next]
    ) {
      // Blocks nest, so every one closed before this opens is on top of the stack.
      while ((open.at(-1)?.close ?? Number.POSITIVE_INFINITY) < block.open) open.pop();
      open.push(block);
      next += 1;
    }
    while ((open.at(-1)?.close ?? Number.POSITIVE_INFINITY) <= index) open.pop();
    return open.at(-1);
  };
}

/** Keyframe name → whether it moves anything. A body with any non-STILL property moves. */
export function keyframeMotion(
  files: readonly StyleFile[],
  memo?: GuardSources['memoBlank'],
): ReadonlyMap<string, boolean> {
  const moves = new Map<string, boolean>();
  for (const file of files) {
    const text = memo?.(blank, file.scss) ?? blank(file.scss);
    for (const block of blocksOf(text, file.scss)) {
      if (block.keyframes === null) continue;
      const body = text.slice(block.open + 1, block.close);
      const properties = [...body.matchAll(/([\\w-]+)\\s*:[^;{}]*[;}]/g)].map((m) =>
        (m[1] ?? '').toLowerCase(),
      );
      const moving = properties.some((property) => !STILL.has(property));
      // A name defined twice (two modules, both hashed by CSS modules) counts as moving if either
      // does: the conservative reading, since the scan cannot tell which one a rule meant.
      moves.set(block.keyframes, (moves.get(block.keyframes) ?? false) || moving);
    }
  }
  return moves;
}

/**
 * Every call (\`tokens.easing('in-out')\`, \`calc(…)\`) blanked to as many spaces, so offsets hold.
 * Innermost first, until none is left: nesting has no fixed depth.
 */
const withoutCalls = (value: string): string => {
  let out = value;
  for (;;) {
    const next = out.replaceAll(/[\\w.-]*\\([^()]*\\)/g, (call) => ' '.repeat(call.length));
    if (next === out) return out;
    out = next;
  }
};

const IDENTIFIER = /^-?[a-z_][\\w-]*$/i;

/**
 * The keyframe names an \`animation\` / \`animation-name\` value applies. \`raw\` is the same span
 * before blanking: a quoted name (\`animation: "spin" 1s\`) is a name, and only it holds the text.
 */
function animationNames(value: string, raw: string): readonly string[] {
  // A quoted call argument is the call's, never a name: only quotes outside every call count.
  const quoted = [...withoutCalls(value).matchAll(/'( *)'/g)].map((found) =>
    raw.slice((found.index ?? 0) + 1, (found.index ?? 0) + 1 + (found[1] ?? '').length),
  );
  const bare = withoutCalls(value)
    .split(/[\\s,]+/)
    .filter((token) => IDENTIFIER.test(token) && !ANIMATION_KEYWORDS.has(token.toLowerCase()));
  return [...quoted.filter((name) => name !== ''), ...bare];
}

/** The property each comma-separated part of a \`transition\` names (undefined: none named). */
function transitionTargets(value: string): readonly (string | undefined)[] {
  return withoutCalls(value)
    .split(',')
    .map((part) =>
      part
        .trim()
        .split(/\\s+/)
        .find((token) => IDENTIFIER.test(token) && !TIMING.has(token.toLowerCase()))
        ?.toLowerCase(),
    );
}

const WRAP = '@media (prefers-reduced-motion: no-preference) { … }';

/** Pure — the caller does the I/O — so the rule is testable without a filesystem. */
export function unguardedMotion(
  files: readonly StyleFile[],
  memo?: GuardSources['memoBlank'],
): readonly Finding[] {
  const known = keyframeMotion(files, memo);
  const findings: Finding[] = [];
  for (const file of files) {
    const text = memo?.(blank, file.scss) ?? blank(file.scss);
    const blocks = blocksOf(text, file.scss);
    const local = keyframeMotion([file], memo);
    const lineOf = lineIndex(text);
    const report = (index: number, what: string, why: string): void => {
      const at = \`\${file.path}:\${lineOf(index)}\`;
      findings.push({
        code: CODE,
        cause: \`\${at} \${what} for every reader, including one whose OS asks for reduced motion — \${why}\`,
        fix: \`move it inside \${WRAP} at \${at}, so a reduced-motion reader gets the still state — then: x verify --only boundaries\`,
        at,
      });
    };

    const parentAt = blockSweep(blocks);
    for (const block of blocks) {
      if (!/^@view-transition\\b/i.test(block.prelude)) continue;
      const parent = parentAt(block.open - 1);
      if (parent?.aware === true) continue;
      // \`navigation\` starts at \`none\`: only a value other than it turns transitions on.
      const navigation = /(?<![\\w-])navigation\\s*:\\s*([^;}]*)/i.exec(
        text.slice(block.open + 1, block.close),
      );
      if (navigation === null || /^none$/i.test((navigation[1] ?? '').trim())) continue;
      report(
        block.open,
        'turns on cross-document view transitions',
        'their animations run on \`::view-transition-*\` pseudo-elements, which the reset’s \`*, *::before, *::after\` duration override never matches',
      );
    }

    const blockAt = blockSweep(blocks);
    for (const match of text.matchAll(MOTION_DECLARATION)) {
      if (match[3] === '{') continue; // \`.transition:hover {\` is a selector, not a declaration.
      const block = blockAt(match.index);
      if (block === undefined || block.aware || block.keyframes !== null) continue;
      const property = (match[1] ?? '').toLowerCase();
      const value = (match[2] ?? '').trim();
      if (/^(?:none|initial|inherit|unset|revert)$/i.test(value)) continue;

      if (property === 'animation-timeline') {
        if (/^auto$/i.test(value)) continue;
        report(
          match.index,
          \`drives an animation from scroll (\\\`animation-timeline: \${value}\\\`)\`,
          'a scroll-driven animation has no duration for the reset’s 0.01ms override to shorten',
        );
        continue;
      }

      if (property === 'animation' || property === 'animation-name') {
        const [start, end] = match.indices?.[2] ?? [0, 0];
        const moving = animationNames(match[2] ?? '', file.scss.slice(start, end)).filter(
          (name) => local.get(name) ?? known.get(name) ?? true,
        );
        if (moving.length === 0) continue;
        report(
          match.index,
          \`plays @keyframes \${moving.join(', ')}, which moves something (or is defined where this scan cannot read it)\`,
          'the reset shortens it to 0.01ms but its end state still lands; keyframes that only change opacity or colour pass',
        );
        continue;
      }

      const moved = transitionTargets(value).filter(
        (target): target is string => target !== undefined && MOVES.test(target),
      );
      if (moved.length === 0) continue;
      report(
        match.index,
        \`transitions \${moved.join(', ')}\`,
        'the reset makes the transition instant, but the box still moves; colour and opacity transitions pass',
      );
    }
  }
  return findings;
}

export const guard: Guard = {
  summary: 'motion plays only inside a prefers-reduced-motion: no-preference block',
  // REPORT ONLY: warnings on the \`boundaries\` step; a shipped.json "error" row gates it.
  severity: 'warning',
  async check(_root, sources) {
    const sheets = await sources.files('{apps,packages}/**/*.scss');
    return unguardedMotion(
      sheets.map((file) => ({ path: file.path, scss: file.text })),
      sources.memoBlank,
    );
  },
};
`;

/** `guards/motion-reduced.ts` and its test. No index, no registry — the directory registers it. */
export const motionReducedGuardFiles = (): readonly GeneratedFile[] => [
  { path: `guards/${NAME}.ts`, contents: source() },
  { path: `guards/${NAME}.test.ts`, contents: motionReducedTest(CODE) },
];
