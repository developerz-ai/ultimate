// What `x --help` evaluates, and so what every command evaluates before its own body: the module
// count from `bin.ts`, each raise stated with its number and reason, on the rule of
// `serve-graph-ceilings-fixture.ts`. `registry-lazy.test.ts` holds a build to it.

/**
 * measured: 350 modules (`Bun.build` metafile, static edges from `bin.ts`, 2026-12-24) — 1,183
 * until `x env`'s, `x secrets`' and `x db`'s specs stopped reading one constant each out of a module
 * with the storage, push and db packages behind it.
 * why: the measurement plus 10%, so a new command's spec fits and a subsystem arriving does not.
 */
export const HELP_CEILING = 385;
