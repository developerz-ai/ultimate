// Types for the two Babel packages the island JSX transform calls. Neither ships declarations and
// no `@types/solidjs__babel-plugin` exists — and `@ultimat3/cli` ships SOURCE, so an APP typechecks
// `solid-loader.ts` and a `@types/*` devDependency here would never reach it. Only the surface
// actually called is declared: a fuller copy of Babel's types is a second one to keep in step.

declare module '@babel/core' {
  export interface BabelTransformOptions {
    readonly filename?: string;
    readonly babelrc?: boolean;
    readonly configFile?: boolean;
    /** Keep each output line at its source line number — a coverage build's only. */
    readonly retainLines?: boolean;
    readonly parserOpts?: { readonly plugins?: readonly string[] };
    /** `[plugin, options]` pairs. The plugin itself is opaque here — it is never called. */
    readonly plugins?: readonly (readonly [unknown, unknown])[];
  }
  export interface BabelFileResult {
    readonly code?: string | null;
  }
  export function transformAsync(
    source: string,
    options: BabelTransformOptions,
  ): Promise<BabelFileResult | null>;

  /** The syntax and scope facts the Solid upgrade codemods consume. */
  export interface BabelNode {
    readonly type: string;
    readonly start?: number | null;
    readonly end?: number | null;
    readonly value?: unknown;
    readonly name?: string;
    readonly source?: BabelNode | null;
    readonly callee?: BabelNode;
    readonly imported?: BabelNode;
    readonly local?: BabelNode;
    readonly importKind?: string | null;
    readonly exportKind?: string | null;
    readonly specifiers?: readonly BabelNode[];
  }
  export interface BabelPath {
    readonly node: BabelNode;
    readonly scope: { getBinding(name: string): unknown };
  }
  export function parseAsync(source: string, options: BabelTransformOptions): Promise<unknown>;
  export function traverse(ast: unknown, visitors: { enter(path: BabelPath): void }): void;
}

declare module '@solidjs/babel-plugin' {
  /** A Babel plugin factory, handed straight to `plugins:` and never invoked by this package. */
  const plugin: unknown;
  // `export =`, not `export default`: the package really is CommonJS whose `module.exports` IS the
  // factory, and that is what `esModuleInterop` gives the default import. It also keeps this file
  // clear of `noDefaultExport`, which `biome.json` waives for `scss.d.ts` alone.
  export = plugin;
}
