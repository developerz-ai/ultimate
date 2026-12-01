// `x shot`'s declaration, apart from its body: the parser, `x help` and the `errors` step
// read it without loading `cmd-shot.ts`, which `registry.ts` imports only when the command runs.

import type { CommandSpec } from './parse';

export const shotSpec: CommandSpec = {
  name: 'shot',
  summary: 'photograph one route, one island in a state it declares, or every island in the app',
  usage:
    'x shot <route> [--locale <l>] [--theme light|dark] [--viewport 390x844,1440x900] [--against <png|.x/design/<slug>>] | --matrix [<route>] | --island <name> [--state <id>] | --all-islands [--cookie <name=value>] [--cookie-file <path|->] [--expect-status 404] [--port 0] [--out <dir>] [--settle 2000] [--json]',
  requiresApp: true,
  flags: [
    { name: 'port', type: 'string', summary: 'dev port (0 lets the kernel pick a free one)' },
    { name: 'out', type: 'string', summary: 'where shot.png and verdict.json are written' },
    { name: 'full', type: 'boolean', summary: 'whole page, not the fold', default: true },
    { name: 'settle', type: 'string', summary: 'ms to wait after load before capturing' },
    { name: 'timeout', type: 'string', summary: 'ms one navigation may take' },
    {
      name: 'expect-status',
      type: 'string',
      summary:
        'the document status this shot is ok with (e.g. 404); absent: any 2xx, else it fails',
    },
    { name: 'browser', type: 'string', summary: 'Chrome or Chromium binary to launch' },
    {
      name: 'cdp-url',
      type: 'string',
      summary: 'attach to a browser somebody else is running (a provider session, a sidecar)',
    },
    { name: 'allow-hosts', type: 'string', summary: 'extra hosts the page may request' },
    {
      name: 'cookie',
      type: 'string',
      summary:
        'name=value[,name=value] set for the app before the first navigation (e.g. consent=granted); visible in the process list: a session goes in --cookie-file',
    },
    {
      name: 'cookie-file',
      type: 'string',
      summary:
        'cookies from a file (one name=value per line, mode 600) or "-" for standard input: the same cookies as --cookie, kept out of the process list',
    },
    {
      name: 'theme',
      type: 'string',
      summary: "light or dark, stored as the visitor's choice; absent is the app's own default",
    },
    {
      name: 'locale',
      type: 'string',
      summary:
        "one of the app's locales: sent as Accept-Language, and a /<locale>/ prefix unless it is the default (absent: the default locale, pinned)",
    },
    // A flag and not a second command, for `--island`'s reason below: the matrix is many route
    // shots, each one exactly what `x shot <route> --locale <l> --theme <t>` would take.
    {
      name: 'matrix',
      type: 'boolean',
      summary:
        'every site route × locale × light/dark × 390x844/1440x900 (or --viewport) into .x/shot/matrix/, plus an index.html contact sheet',
    },
    // One flag, read as a list, rather than a repeatable one: the parser keeps the last value of a
    // repeated flag, so `--viewport a --viewport b` would photograph `b` alone and say nothing.
    {
      name: 'viewport',
      type: 'string',
      summary:
        '<w>x<h>[,<w>x<h>] — a route once per size into <out>/<w>x<h>/; with --matrix, its sizes',
    },
    // A FLAG on `x shot` and never a second command: photographing a route and photographing a
    // component are one job with two subjects, and a parallel command would be the second path
    // axiom 1 refuses.
    {
      name: 'island',
      type: 'string',
      summary: 'photograph one island in every state it declares',
    },
    {
      name: 'state',
      type: 'string',
      summary: 'one declared state of that island, not all of them',
    },
    // Its own SPELLING and never `--island` with no value: the parser refuses a bare `--island`
    // ("expects a value") and `--island=` is an empty name, so "every island" had no form a
    // reader could type that could not be read as a mistyped one. A boolean cannot be confused
    // with a name, and `x shot --all-islands` says what it does beside `x shot --island <name>`.
    {
      name: 'all-islands',
      type: 'boolean',
      summary: 'every island in the app, in every state it declares, plus an index.md',
    },
    // A flag on `x shot`, not a second command: comparing a route with a reference is photographing
    // that route, plus one diff per picture.
    {
      name: 'against',
      type: 'string',
      summary:
        'a PNG, or a `x design research` directory: each picture compared with the reference shot of its width and scheme — diff-<w>-<scheme>.png and a similarity in verdict.json, never gating',
    },
  ],
};
