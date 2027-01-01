// What every Babel call of this package is told: read nothing of the app's that says how to compile.
// Without the last one Babel looks for the app's browser list, and where there is none resolves
// `defaults` against data it calls old, on stderr, half a year after it was installed.

export const BABEL_ALONE = {
  babelrc: false,
  configFile: false,
  browserslistConfigFile: false,
} as const;
