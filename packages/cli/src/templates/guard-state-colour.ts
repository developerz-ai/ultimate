// The `state-colour` guard `x new` ships, REPORT ONLY: a state rule that repaints a coloured base's
// background states the text colour too, or a higher-specificity global rule decides it and the
// label can vanish into its own background. Promoted from two apps' copies.

import { guardCode } from './guard';
import { stateColourTest } from './guard-state-colour-test';
import type { GeneratedFile } from './naming';

/** Derived from the guard's name, never a literal: an `X_*` literal here is a FRAMEWORK code. */
const NAME = 'state-colour';
const CODE = guardCode(NAME);

const source =
  (): string => `// state-colour: an interactive state that repaints the background repaints the text with it.
// \`x verify\` discovers every file in \`guards/\` and runs its \`guard\` inside the \`boundaries\` step —
// nothing registers this file, so nothing can forget to. Delete it to drop the rule.
//
// Why, from production: \`.primary { background: accent; color: accent-fg }\` and
// \`.primary:hover { background: accent-strong }\`. A global \`a:hover { color: … }\` is (0,1,1) and
// outranks the class's (0,1,0), so on an \`<a class="primary">\` the hover swapped only the ground —
// accent-strong text on accent-strong, 1.00:1, a label that vanished under the pointer.
// \`.primary:hover\` is (0,2,0): stating \`color\` beside its background wins over any such rule.
// So: a state rule that sets \`background\`/\`background-color\` also sets \`color\` when the base rule
// of that same selector in the same sheet sets one. Read: \`{apps,packages}/**/*.scss\`.
// REPORT ONLY (\`severity: 'warning'\`): listed, never red.

import type { Finding, Guard } from '@ultimat3/cli';

/** The app owns the codes its own conventions raise — this one is named for the guard. */
const CODE = '${CODE}';

/** Comments blanked IN PLACE; \`//\` is no comment after a \`:\`, a word or a quote (\`url(https://…)\`). */
const blank = (scss: string): string =>
  scss.replaceAll(/\\/\\*[\\s\\S]*?\\*\\/|(?<![:\\w'"\`])\\/\\/[^\\n]*/g, (match) =>
    match.replaceAll(/[^\\n]/g, ' '),
  );

/**
 * The states a pointer, a keyboard or the page itself puts a control in. \`data-*\` attributes are
 * deliberately absent: a \`[data-status='degraded']\` variant is a second base, not an interaction,
 * and the reset has no rule that could reach it.
 */
const STATE =
  /:hover\\b|:active\\b|:focus-visible\\b|:focus-within\\b|:focus\\b|:checked\\b|\\[aria-(?:current|selected|pressed|expanded|checked)(?:[~|^$*]?=[^\\]]*)?\\]/;
const STATE_GLOBAL = new RegExp(STATE.source, 'g');
/** \`:not(:disabled)\` narrows a state; it is not part of the base the author declared colours on. */
const NOT = /:not\\((?:[^()]|\\([^()]*\\))*\\)/g;
const BACKGROUND = new Set(['background', 'background-color']);

export interface StyleFile {
  /** App-root-relative POSIX path, so the finding names the file an author opens. */
  readonly path: string;
  readonly scss: string;
}

interface Rule {
  readonly selectors: readonly string[];
  readonly properties: ReadonlySet<string>;
  readonly line: number;
}

/** Split on the commas that separate selectors, never the ones inside \`:is(a, b)\` or \`[x=","]\`. */
function splitSelectors(prelude: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of prelude) {
    if (ch === '(' || ch === '[') depth += 1;
    else if (ch === ')' || ch === ']') depth -= 1;
    if (ch === ',' && depth === 0) {
      parts.push(current);
      current = '';
    } else current += ch;
  }
  parts.push(current);
  return parts.map((part) => part.replaceAll(/\\s+/g, ' ').trim()).filter((part) => part !== '');
}

/** Sass nesting: \`&\` is the parent; without one, the child is a descendant of it. */
function resolve(parents: readonly string[], prelude: string): string[] {
  const children = splitSelectors(prelude);
  if (parents.length === 0) return children;
  const out: string[] = [];
  for (const parent of parents) {
    for (const child of children) {
      out.push(child.includes('&') ? child.replaceAll('&', parent) : \`\${parent} \${child}\`);
    }
  }
  return out;
}

/** The index of the \`}\` closing an interpolation whose body starts at \`from\`, nesting counted; the
 * last index when it never closes. */
function interpolationEnd(text: string, from: number): number {
  let depth = 1;
  for (let i = from; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return text.length - 1;
}

/**
 * Every style rule in the file, nesting resolved to flat selectors. At-rules that wrap rules
 * (\`@media\`, \`@supports\`, \`@include x { … }\`, \`@if\`) are transparent — what they hold still belongs
 * to the selector outside them. A \`@mixin\`/\`@function\` body is skipped: its \`&\` is whoever
 * includes it, which a text scan cannot know.
 */
function rulesOf(scss: string): Rule[] {
  const text = blank(scss);
  const rules: Rule[] = [];
  // Each open block: the selectors it stands for (\`undefined\` for a skipped body) and the
  // properties declared directly inside it.
  const stack: { selectors: string[] | undefined; properties: Set<string>; line: number }[] = [];
  let buffer = '';
  let bufferStart = 0;
  let line = 1;
  const current = () => stack.at(-1);
  const declare = (statement: string) => {
    const colon = statement.indexOf(':');
    if (colon <= 0) return;
    const property = statement.slice(0, colon).trim().toLowerCase();
    if (/^[a-z-]+$/.test(property)) current()?.properties.add(property);
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (ch === '\\n') line += 1;
    // \`#{…}\` and quoted strings carry braces and semicolons that are not structure. An
    // interpolation may nest (\`#{t.role('c-#{$n}')}\`); an unclosed one or an unclosed quote runs
    // to the end of the text. The cursor only ever moves forward, so every sheet finishes.
    if (ch === '#' && text.charAt(i + 1) === '{') {
      const end = interpolationEnd(text, i + 2);
      const chunk = text.slice(i, end + 1);
      line += chunk.split('\\n').length - 1;
      buffer += chunk;
      i = end;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const close = text.indexOf(ch, i + 1);
      const end = close === -1 ? text.length - 1 : close;
      const chunk = text.slice(i, end + 1);
      line += chunk.split('\\n').length - 1;
      buffer += chunk;
      i = end;
      continue;
    }
    if (buffer.trim() === '') bufferStart = line;
    if (ch === '{') {
      const prelude = buffer.trim();
      buffer = '';
      const parent = current();
      const parentSelectors = parent ? parent.selectors : [];
      let selectors: string[] | undefined;
      if (parentSelectors === undefined || /^@(?:mixin|function)\\b/.test(prelude)) {
        selectors = undefined;
      } else if (prelude.startsWith('@')) {
        selectors = parentSelectors;
      } else {
        selectors = resolve(parentSelectors, prelude);
      }
      stack.push({ selectors, properties: new Set(), line: bufferStart });
    } else if (ch === ';') {
      declare(buffer);
      buffer = '';
    } else if (ch === '}') {
      declare(buffer);
      buffer = '';
      const block = stack.pop();
      // An at-rule block shares its parent's selectors; its declarations belong to that parent.
      if (block?.selectors && block.properties.size > 0) {
        rules.push({ selectors: block.selectors, properties: block.properties, line: block.line });
      }
    } else {
      buffer += ch;
    }
  }
  return rules;
}

const baseOf = (selector: string): string =>
  selector.replaceAll(NOT, '').replaceAll(STATE_GLOBAL, '').replaceAll(/\\s+/g, ' ').trim();

/** Pure — the caller does the I/O — so the rule is testable without a filesystem. */
export function unstatedStateColours(files: readonly StyleFile[]): readonly Finding[] {
  const findings: Finding[] = [];
  for (const file of files) {
    const rules = rulesOf(file.scss);
    const coloured = new Set<string>();
    for (const rule of rules) {
      if (!rule.properties.has('color')) continue;
      for (const selector of rule.selectors) coloured.add(selector.replaceAll(/\\s+/g, ' ').trim());
    }
    for (const rule of rules) {
      if (rule.properties.has('color')) continue;
      if (![...rule.properties].some((property) => BACKGROUND.has(property))) continue;
      for (const selector of rule.selectors) {
        if (!STATE.test(selector)) continue;
        const base = baseOf(selector);
        if (base === '' || !coloured.has(base)) continue;
        findings.push({
          code: CODE,
          cause: \`\${file.path}:\${rule.line} \\\`\${selector}\\\` repaints the background but not the text, while \\\`\${base}\\\` sets a colour — the text in that state goes to whichever rule outranks \\\`\${base}\\\` (a global \\\`a:hover\\\` is (0,1,1)), which is how a hovered button painted its label in its own background colour\`,
          fix: \`state \\\`color\\\` beside the background in the rule at \${file.path}:\${rule.line} (a semantic token, usually the base's own) — then: x verify --only boundaries\`,
          at: \`\${file.path}:\${rule.line}\`,
        });
      }
    }
  }
  return findings;
}

export const guard: Guard = {
  summary: 'a state that repaints the background states the text colour too',
  // REPORT ONLY: findings are warnings on the \`boundaries\` step. Delete this line to enforce it.
  severity: 'warning',
  async check(_root, sources) {
    const sheets = await sources.files('{apps,packages}/**/*.scss');
    return unstatedStateColours(sheets.map((file) => ({ path: file.path, scss: file.text })));
  },
};
`;

/** `guards/state-colour.ts` and its test. No index, no registry — the directory registers it. */
export const stateColourGuardFiles = (): readonly GeneratedFile[] => [
  { path: `guards/${NAME}.ts`, contents: source() },
  { path: `guards/${NAME}.test.ts`, contents: stateColourTest(CODE) },
];
