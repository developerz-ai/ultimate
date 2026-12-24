// The one way a codemod runs: over LF text with no BOM, and JSON in two spaces, whatever the
// checkout holds, each write put back in its file's own form. A codemod that read the raw bytes
// wrote LF lines into a CRLF file, or missed its multi-line snippet there, so none reads them.

import type { Codemod, CodemodApp, CodemodResult } from './codemod';
import { fileText } from './engine-edits';
import { jsonIndent } from './json-layout';

/** `app` as LF text. A path read through it is the file's text; one written keeps the file's form. */
export function lineEndingView(app: CodemodApp): CodemodApp {
  const stored = async (path: string, source: string, like?: string): Promise<string> => {
    const held = (await app.read(path)) ?? (like === undefined ? undefined : await app.read(like));
    // A new file nobody moved is written as the codemod spells it: no file says otherwise.
    if (held === undefined) return source;
    const file = fileText(held);
    return file.restore(jsonIndent(path, file.text).restore(fileText(source).text));
  };
  return {
    root: app.root,
    read: async (path) => {
      const held = await app.read(path);
      return held === undefined ? undefined : jsonIndent(path, fileText(held).text).text;
    },
    write: async (path, source, like) => app.write(path, await stored(path, source, like), like),
    remove: (path) => app.remove(path),
    exists: (path) => app.exists(path),
    glob: (pattern) => app.glob(pattern),
    // Over another view, the inner one alone knows the file's form.
    stored: app.stored ?? ((path, source) => stored(path, source)),
  };
}

/** `codemod` over `app`, line endings kept: what the engine and every other caller runs. */
export const runCodemod = (codemod: Codemod, app: CodemodApp): Promise<CodemodResult> =>
  codemod.run(lineEndingView(app));
