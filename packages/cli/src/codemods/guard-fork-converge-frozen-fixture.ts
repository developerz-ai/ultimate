// FROZEN at v32.0.1: the shipped `motion-adapter` guard as that release wrote it, and an app's fork
// of it (`guards/app-motion-adapter.ts`) that only excludes paths and one import specifier. The
// guard-fork-converge codemod's input; test support, never rendered from today's template.

export const FROZEN_SHIPPED_MOTION_ADAPTER = `// motion-adapter: motion and GPU effects come from the framework's adapter, never a direct engine.
// \`x verify\` discovers every file in \`guards/\` and runs its \`guard\` inside the \`boundaries\`
// step — nothing registers this file, so nothing can forget to. Delete it to drop the rule.
//
// Read: an import, re-export, \`import()\` or \`require()\` of an engine's package or one of its
// subpaths, in a script outside tests. An error; a \`guards/shipped.json\` row can lower it.

import type { Finding, Guard } from '@ultimat3/cli';

/** The app owns the codes its own conventions raise — this one is named for the guard. */
const CODE = 'X_MOTION_ADAPTER';

const MOTION_FIX =
  "animate, stagger, inView, scrollLinked, layout, Presence from '@ultimat3/ui/motion'";
const GPU_FIX =
  "ShaderBackground, EffectCanvas or another effect from '@ultimat3/effects' (its static frame is the fallback)";

/** Package → the framework surface that does its job. */
const ENGINES: Readonly<Record<string, string>> = {
  motion: MOTION_FIX,
  'motion-dom': MOTION_FIX,
  'framer-motion': MOTION_FIX,
  gsap: MOTION_FIX,
  animejs: MOTION_FIX,
  'solid-motionone': MOTION_FIX,
  'solid-transition-group': "Presence, PresenceList from '@ultimat3/ui/motion'",
  '@paper-design/shaders': GPU_FIX,
  shaders: GPU_FIX,
  ogl: GPU_FIX,
  three: GPU_FIX,
};

export interface ScriptFile {
  /** App-root-relative POSIX path, so the finding names the file an author opens. */
  readonly path: string;
  readonly source: string;
}

const SPECIFIER = /(?:\\bfrom\\s*|\\bimport\\s*\\(?\\s*|\\brequire\\s*\\(\\s*)(['"])([^'"\\n]+)\\1/g;

/** \`three/examples/jsm/x\` → \`three\`; \`@paper-design/shaders/react\` → \`@paper-design/shaders\`. */
const packageOf = (specifier: string): string =>
  specifier
    .split('/')
    .slice(0, specifier.startsWith('@') ? 2 : 1)
    .join('/');

/** Comments blanked in place; string bodies too when \`strings\` — a string is never a comment. */
export const blankScript = (text: string, strings = false): string => {
  const pad = (chunk: string): string => chunk.replaceAll(/[^\\n]/g, ' ');
  const parts: string[] = [];
  let kept = 0;
  let i = 0;
  /** Everything since the last cut is code and is copied as one run, never per character. */
  const cut = (from: number, to: number, replacement: string): void => {
    parts.push(text.slice(kept, from), replacement);
    kept = to;
    i = to;
  };
  while (i < text.length) {
    const ch = text[i] ?? '';
    const next = text[i + 1];
    if (ch === '/' && (next === '/' || next === '*')) {
      const close = next === '/' ? text.indexOf('\\n', i) : text.indexOf('*/', i + 2);
      const end = close === -1 ? text.length : next === '/' ? close : close + 2;
      cut(i, end, pad(text.slice(i, end)));
    } else if (ch === "'" || ch === '"' || ch === '\`') {
      let j = i + 1;
      while (j < text.length && text[j] !== ch) {
        if (text[j] === '\\\\') j += 1;
        else if (ch !== '\`' && text[j] === '\\n') break;
        j += 1;
      }
      const end = Math.min(j + 1, text.length);
      if (strings) cut(i, end, pad(text.slice(i, end)));
      else i = end;
    } else i += 1;
  }
  parts.push(text.slice(kept));
  return parts.join('');
};

/** Pure — the caller does the I/O — so the rule is testable without a filesystem. */
export function motionAdapter(files: readonly ScriptFile[]): readonly Finding[] {
  const findings: Finding[] = [];
  for (const file of files) {
    const text = blankScript(file.source);
    for (const match of text.matchAll(SPECIFIER)) {
      const engine = packageOf(match[2] ?? '');
      if (!Object.hasOwn(ENGINES, engine)) continue;
      const at = \`\${file.path}:\${text.slice(0, match.index).split('\\n').length}\`;
      findings.push({
        code: CODE,
        cause: \`\${at} imports \${engine}, a second animation or effect engine — the app moves at one tempo, under one reduced-motion rule, through the framework's own\`,
        fix: \`import \${ENGINES[engine]} at \${at}, then remove \${engine} from package.json and run: x verify --only boundaries\`,
        at,
      });
    }
  }
  return findings;
}

export const guard: Guard = {
  summary:
    'motion and effects come from @ultimat3/ui/motion and @ultimat3/effects, never a direct engine',
  async check(_root, sources) {
    const code = await sources.files('{apps,packages}/**/*.{ts,tsx}');
    return motionAdapter(
      code
        .filter((file) => !/\\.(?:test|spec|d)\\.tsx?$/.test(file.path))
        .map((file) => ({ path: file.path, source: file.text })),
    );
  },
};
`;

export const FROZEN_FORK_MOTION_ADAPTER = `// motion-adapter, with this game's one renderer entry point admitted.
// guards/shipped.json selects this app guard in place of the unmodified shipped rule.
// \`x verify\` discovers every file in \`guards/\` and runs its \`guard\` inside the \`boundaries\`
// step — nothing registers this file, so nothing can forget to. Delete it to drop the rule.
//
// Read: an import, re-export, \`import()\` or \`require()\` of an engine's package or one of its
// subpaths, in a script outside tests. An error; a \`guards/shipped.json\` row can lower it.

import type { Finding, Guard } from '@ultimat3/cli';

/** The app owns the codes its own conventions raise — this one is named for the guard. */
const CODE = 'X_MOTION_ADAPTER';

const MOTION_FIX =
  "animate, stagger, inView, scrollLinked, layout, Presence from '@ultimat3/ui/motion'";
const GPU_FIX =
  "ShaderBackground, EffectCanvas or another effect from '@ultimat3/effects' (its static frame is the fallback)";

/** Package → the framework surface that does its job. */
const ENGINES: Readonly<Record<string, string>> = {
  motion: MOTION_FIX,
  'motion-dom': MOTION_FIX,
  'framer-motion': MOTION_FIX,
  gsap: MOTION_FIX,
  animejs: MOTION_FIX,
  'solid-motionone': MOTION_FIX,
  'solid-transition-group': "Presence, PresenceList from '@ultimat3/ui/motion'",
  '@paper-design/shaders': GPU_FIX,
  shaders: GPU_FIX,
  ogl: GPU_FIX,
  three: GPU_FIX,
};

export interface ScriptFile {
  /** App-root-relative POSIX path, so the finding names the file an author opens. */
  readonly path: string;
  readonly source: string;
}

/** Generated shader bindings: written by the asset pipeline, never by hand. */
const GENERATED = new Set([
  'packages/renderer/src/generated/nodes.ts',
  'packages/renderer/src/generated/gone.ts',
]);

const SPECIFIER = /(?:\\bfrom\\s*|\\bimport\\s*\\(?\\s*|\\brequire\\s*\\(\\s*)(['"])([^'"\\n]+)\\1/g;

/** \`three/examples/jsm/x\` → \`three\`; \`@paper-design/shaders/react\` → \`@paper-design/shaders\`. */
const packageOf = (specifier: string): string =>
  specifier
    .split('/')
    .slice(0, specifier.startsWith('@') ? 2 : 1)
    .join('/');

/** Comments blanked in place; string bodies too when \`strings\` — a string is never a comment. */
export const blankScript = (text: string, strings = false): string => {
  const pad = (chunk: string): string => chunk.replaceAll(/[^\\n]/g, ' ');
  const parts: string[] = [];
  let kept = 0;
  let i = 0;
  /** Everything since the last cut is code and is copied as one run, never per character. */
  const cut = (from: number, to: number, replacement: string): void => {
    parts.push(text.slice(kept, from), replacement);
    kept = to;
    i = to;
  };
  while (i < text.length) {
    const ch = text[i] ?? '';
    const next = text[i + 1];
    if (ch === '/' && (next === '/' || next === '*')) {
      const close = next === '/' ? text.indexOf('\\n', i) : text.indexOf('*/', i + 2);
      const end = close === -1 ? text.length : next === '/' ? close : close + 2;
      cut(i, end, pad(text.slice(i, end)));
    } else if (ch === "'" || ch === '"' || ch === '\`') {
      let j = i + 1;
      while (j < text.length && text[j] !== ch) {
        if (text[j] === '\\\\') j += 1;
        else if (ch !== '\`' && text[j] === '\\n') break;
        j += 1;
      }
      const end = Math.min(j + 1, text.length);
      if (strings) cut(i, end, pad(text.slice(i, end)));
      else i = end;
    } else i += 1;
  }
  parts.push(text.slice(kept));
  return parts.join('');
};

/** Pure — the caller does the I/O — so the rule is testable without a filesystem. */
export function motionAdapter(files: readonly ScriptFile[]): readonly Finding[] {
  const findings: Finding[] = [];
  for (const file of files) {
    if (GENERATED.has(file.path)) continue;
    const text = blankScript(file.source);
    for (const match of text.matchAll(SPECIFIER)) {
      const engine = packageOf(match[2] ?? '');
      if (!Object.hasOwn(ENGINES, engine)) continue;
      // The WebGPU game renderer is the one place three is the product, not decoration.
      if (file.path === 'packages/renderer/src/scene.ts' && match[2] === 'three/webgpu') continue;
      const at = \`\${file.path}:\${text.slice(0, match.index).split('\\n').length}\`;
      findings.push({
        code: CODE,
        cause: \`\${at} imports \${engine}, a second animation or effect engine — the app moves at one tempo, under one reduced-motion rule, through the framework's own\`,
        fix: \`import \${ENGINES[engine]} at \${at}, then remove \${engine} from package.json and run: x verify --only boundaries\`,
        at,
      });
    }
  }
  return findings;
}

export const guard: Guard = {
  summary: 'framework motion and effects with one WebGPU/WebGL game renderer',
  async check(_root, sources) {
    const code = await sources.files('{apps,packages}/**/*.{ts,tsx}');
    return motionAdapter(
      code
        .filter((file) => !/\\.(?:test|spec|d)\\.tsx?$/.test(file.path))
        .map((file) => ({ path: file.path, source: file.text })),
    );
  },
};
`;
