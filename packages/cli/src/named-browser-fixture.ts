// The browser a test names for a command that looks for one at its end (`x new`, `x doctor`). A path in
// `CHROME_PATH` is taken as given; without one the command starts the machine's Chrome to see whether
// it can, and on a fresh CI runner that first start alone took over the 5 s a test has (2026-12-25).

/** A file that exists, so a browser is "found", and that no command under test ever starts. */
export const NAMED_BROWSER = { CHROME_PATH: process.execPath } as const;
