// The `cli.dev.refresh.*` rows of the CLI catalog: the end of the terminal's reload line, and the bar
// an open tab draws when it does not refresh by itself. Data only.

export const REFRESH_MESSAGES = {
  'cli.dev.refresh.told': ', {tabs} open tab(s) told to refresh',
  'cli.dev.refresh.waits': ', {tabs} open tab(s) wait for {codes} to clear: see /_x/services',
  'cli.dev.refresh.typed': 'This page changed. A refresh loses what you typed here.',
  'cli.dev.refresh.fails':
    'With the last save this page answers {status}. It refreshes when a save repairs it.',
  'cli.dev.refresh.button': 'Refresh',
} as const;
