// Where a redirect pointed is the other side's text: a one-time link keeps its value in the path, the
// query, the fragment or the userinfo. A refusal names the origin and whether it is the same one, and
// its span, which leaves the box through every exporter, says no more.

import { describe, expect, test } from 'bun:test';
import { subscribe } from './instrument';
import { outbound } from './outbound';
import type { OutboundFetch } from './outbound-types';

const VALUE = 'one-time-value-7c1e';
const FROM = 'https://api.test/v1/send';

/** What a refused call says anywhere: its error, and its span as an exporter is handed it. */
async function saidOf(fetch: OutboundFetch, redirect: 'error' | 'follow') {
  const spans: unknown[] = [];
  const release = subscribe('span.end', (event) => void spans.push(event.payload));
  try {
    const refused = await outbound(
      { url: FROM, vendor: 'v', dial: 'named', deadlineMs: 5_000, redirect },
      { fetch, env: { ULTIMATE_ENV: 'production' }, resolve: async () => ['93.184.216.34'] },
    ).then(
      () => expect.unreachable('the redirect was refused'),
      (error: Error & { code: string; fix: string; meta: Record<string, unknown> }) => error,
    );
    const { code, cause, fix, meta } = refused;
    expect(spans.length).toBeGreaterThan(0);
    return { code, meta, text: JSON.stringify([code, refused.message, cause, fix, meta, spans]) };
  } finally {
    release();
  }
}

const PLACES: Readonly<Record<string, string>> = {
  'the first segment': `https://other.test/${VALUE}`,
  'a later segment': `https://other.test/confirm/${VALUE}/done`,
  'the query': `https://other.test/confirm?code=${VALUE}`,
  'the fragment': `https://other.test/confirm#${VALUE}`,
  'the user part': `https://user:${VALUE}@other.test/confirm`,
};

describe('unit · outbound · where a redirect pointed', () => {
  for (const [place, location] of Object.entries(PLACES)) {
    test(`a value in ${place} is in no error and no span`, async () => {
      const refused = await saidOf(
        async () => new Response('', { status: 302, headers: { location } }),
        'error',
      );
      expect(refused.code).toBe('X_OUTBOUND_REDIRECTED');
      expect(refused.meta).toMatchObject({
        status: 302,
        location: 'https://other.test',
        sameOrigin: false,
      });
      expect(refused.text).not.toContain(VALUE);
    });

    test(`nor when a transport went there itself, or a hop is refused: ${place}`, async () => {
      const went = await saidOf(async () => {
        const response = new Response('ok');
        Object.defineProperties(response, {
          redirected: { value: true },
          url: { value: location },
        });
        return response;
      }, 'error');
      expect(went.code).toBe('X_OUTBOUND_TRANSPORT_REDIRECTED');
      expect(went.meta).toMatchObject({ location: 'https://other.test', sameOrigin: false });
      expect(went.text).not.toContain(VALUE);
      // A hop the screen refuses is named by its origin too.
      const hop = await saidOf(
        async () =>
          new Response('', {
            status: 302,
            headers: { location: location.replace('https://', 'http://') },
          }),
        'follow',
      );
      expect(hop.code).toBe('X_OUTBOUND_HOST_BLOCKED');
      expect(hop.text).toContain('http://other.test: ');
      expect(hop.text).not.toContain(VALUE);
    });
  }

  test('a redirect inside the same origin says so, and one with no address says that', async () => {
    const to = (headers: Record<string, string>) =>
      saidOf(async () => new Response('', { status: 302, headers }), 'error');
    const same = await to({ location: `/${VALUE}` });
    expect(same.meta).toMatchObject({ location: 'https://api.test', sameOrigin: true });
    expect(same.text).toContain('towards https://api.test, the same origin');
    expect(same.text).not.toContain(VALUE);
    expect((await to({})).meta).toMatchObject({ location: 'nowhere' });
    const opaque = await to({ location: `mailto:${VALUE}` });
    expect(opaque.meta).toMatchObject({ location: 'an address with no origin', sameOrigin: false });
    expect(opaque.text).not.toContain(VALUE);
  });

  test("the app's own address keeps its first segment", async () => {
    const refused = await saidOf(
      async () => new Response('', { status: 302, headers: { location: '/x' } }),
      'error',
    );
    expect(refused.meta['path']).toBe('/v1/…(4 chars)');
  });
});
