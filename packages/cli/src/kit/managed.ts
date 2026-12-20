// What makes a kit file the app's managed copy: the line every one carries under its front matter
// (what rewrites it, the one way to own a variant), and its bytes as the app's OWN formatter prints
// them — Biome 2.6 formats Markdown and JSON, so a raw render failed an app's `lint` (X_LINT_FAILED).

// why: a synchronous file probe; Bun.file answers asynchronously.
import { existsSync } from 'node:fs';
// why: Bun exposes no path-join primitive.
import { join } from 'node:path';
import type { Runner } from '../exec';
import { exec } from '../exec';
import type { KitKind } from './registry';

/** The `app-<name>` path an app's own variant of a managed entry lives at. */
export const appVariantPath = (kind: KitKind, name: string): string =>
  kind === 'skill' ? `.claude/skills/app-${name}/SKILL.md` : `.claude/agents/app-${name}.md`;

/** An HTML comment: invisible to the rendered skill, read by an agent about to edit the file. */
export const managedNote = (kind: KitKind, name: string): string =>
  `<!-- Managed by Ultimate: \`bunx x kit\` rewrites this file and \`bunx x verify\` refuses an edit (X_KIT_DRIFT). To change it, copy it to \`${appVariantPath(kind, name)}\` and add "${name}" to "off" in .claude/kit.json. -->`;

/** A kit file or the marker: a path relative to the app root and its text. */
export interface FormattableFile {
  readonly path: string;
  readonly contents: string;
}

const BIOME_CONFIGS = ['biome.json', 'biome.jsonc'] as const;

/**
 * The YAML between the opening `---` and the next `---` line, as the harness reads it, or null. Any
 * line ending: a CRLF config prints the same front matter with `\r\n`, and the YAML is compared.
 */
function frontMatterOf(text: string): string | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  if (match === null) return null;
  try {
    return JSON.stringify(Bun.YAML.parse(match[1] ?? ''));
  } catch {
    return 'unparsable';
  }
}

/**
 * The formatter's text, only when it still means what the render meant: a reformatted table is the
 * app's style, a front matter the harness reads differently is a skill never invoked.
 */
const sameMeaning = (raw: string, formatted: string): boolean =>
  frontMatterOf(raw) === frontMatterOf(formatted);

/**
 * Every file as the app's own Biome, under its own config, prints it — fed on stdin, so nothing is
 * written here and the caller writes (and judges drift against) these exact bytes. Best effort,
 * like `generate-format-written.ts`: no config, no installed binary, a path the config ignores or a
 * refusal leaves the render as it is, and `lint` judges. The app's binary or none: `bunx` downloads.
 */
export async function formatAsApp<File extends FormattableFile>(
  root: string,
  files: readonly File[],
  runner: Runner = exec,
): Promise<readonly File[]> {
  if (!BIOME_CONFIGS.some((config) => existsSync(join(root, config)))) return files;
  const biome = Bun.which('biome', { PATH: join(root, 'node_modules', '.bin') });
  if (biome === null) return files;
  return Promise.all(
    files.map(async (file): Promise<File> => {
      const result = await runner([biome, 'format', `--stdin-file-path=${file.path}`], {
        cwd: root,
        stdin: file.contents,
      });
      if (!result.ok || result.stdout === '') return file;
      return sameMeaning(file.contents, result.stdout)
        ? { ...file, contents: result.stdout }
        : file;
    }),
  );
}
