// What a request of the client router is for, as the navigation fixtures write it down: `soft`,
// `prefetch`, `refresh` for a `soft` with the header of its own beside it, `full` for the browser's.

export const purposeOf = (headers: Headers): string => {
  const said = headers.get('x-ultimate-navigation') ?? 'full';
  if (said === 'soft') return headers.get('x-ultimate-refresh') === '1' ? 'refresh' : 'soft';
  return said === 'prefetch' || said === 'full' ? said : `unknown:${said}`;
};
