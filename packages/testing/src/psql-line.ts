// One admin server as the start of a line somebody pastes into a shell. From the URL and never as
// `"$TEST_DATABASE_URL"`: the server may have come from `DATABASE_URL`, from a file that shell never
// read or from a config. Never the password: psql asks for it.

import { renderFixShellArg } from '@ultimat3/core';

/** `psql -h … -p … -U … -d …`; what the URL leaves out is left out, and psql has the same default. */
export function psqlTo(adminUrl: string, database?: string): string {
  const { hostname, port, username, pathname } = new URL(adminUrl);
  return [
    'psql',
    ...(hostname === '' ? [] : ['-h', renderFixShellArg(hostname, '<host>')]),
    ...(port === '' ? [] : ['-p', renderFixShellArg(port, '<port>')]),
    ...(username === '' ? [] : ['-U', renderFixShellArg(decodeURIComponent(username), '<user>')]),
    '-d',
    renderFixShellArg(database ?? (pathname.slice(1) || 'postgres'), '<admin database>'),
  ].join(' ');
}
