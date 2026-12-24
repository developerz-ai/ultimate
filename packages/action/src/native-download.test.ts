// `native: { download }` over the real pipeline: a browser's form POST is answered with a text
// attachment (`no-store`, no redirect, no flash), a hostile filename is neutralised, a refusal
// still lands back on its form, and every other caller of the same action gets the output as data.

import { describe, expect, test } from 'bun:test';
import { defineError, userActor } from '@ultimat3/core';
import { ACTION_ANSWER_PARAM } from '@ultimat3/core/page';
import type { HttpConfig } from '@ultimat3/http';
import { defineHttpConfig, httpServer, setRedirect } from '@ultimat3/http';
import { allow } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import type { AnyAction } from './action';
import { action } from './action';
import { ACTION_ANSWER_COOKIE } from './action-answer';
import { toRoute } from './http';
import type { NativeDownload } from './native-download';
import { downloadResponse, NATIVE_DOWNLOAD_MAX_BYTES, safeDownloadName } from './native-download';

const oneProcess = (): HttpConfig => defineHttpConfig({ rateLimit: { scope: 'process' } });

const LockedError = defineError({
  code: 'X_TEST_NATIVE_DOWNLOAD_LOCKED',
  status: 409,
  title: 'action native-download fixture: the codes are locked',
  cause: 'a fixture',
  fix: 'nothing: a fixture',
});

const Codes = t.object({ codes: t.array(t.string) });

const recoveryCodes = (file: (codes: readonly string[]) => NativeDownload | undefined) =>
  action({
    input: t.object({ label: t.string.min(1) }),
    output: Codes,
    policy: allow(),
    native: {
      success: () => '/settings/security?saved=0',
      download: (out) => file(out.codes),
      refusal: () => '/settings/security?again=1',
    },
    handle: ({ input }) => {
      if (input.label === 'locked') throw new LockedError();
      if (input.label === 'redirect') setRedirect('/elsewhere');
      return { codes: ['aaaa-1111', 'bbbb-2222'] };
    },
  }).named('regenerateCodes');

const asText = (codes: readonly string[]): NativeDownload => ({
  filename: 'recovery-codes.txt',
  type: 'text/plain',
  body: `${codes.join('\n')}\n`,
});

const FORM = {
  accept: 'text/html,application/xhtml+xml',
  'content-type': 'application/x-www-form-urlencoded',
  origin: 'http://dev.test',
  referer: 'http://dev.test/settings/security',
};

/** The codes the app's `onError` hook saw: what a 500 was, past the pipeline's opaque answer. */
const faults: string[] = [];

const send = (target: AnyAction, init: RequestInit) => {
  const route = toRoute(target);
  const hooks = {
    onError: (error: unknown) => {
      faults.push(String(Reflect.get(Object(error), 'code')));
    },
  };
  return httpServer({ routes: [route], config: oneProcess(), hooks }).fetch(
    new Request(`http://dev.test${route.path}`, { method: 'POST', ...init }),
  );
};

const post = (target: AnyAction, body: string, headers: Record<string, string>) =>
  send(target, { headers, body });

const answerCookies = (response: Response): readonly string[] =>
  response.headers.getSetCookie().filter((c) => c.startsWith(`${ACTION_ANSWER_COOKIE}_`));

describe('native download: a form POST', () => {
  test('is answered a text/plain attachment under its filename, no-store, no redirect, no flash', async () => {
    const response = await post(recoveryCodes(asText), 'label=phone', FORM);
    expect(response.status).toBe(200);
    expect(response.headers.get('location')).toBeNull();
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(response.headers.get('content-disposition')).toBe(
      `attachment; filename="recovery-codes.txt"; filename*=UTF-8''recovery-codes.txt`,
    );
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(answerCookies(response)).toEqual([]);
    expect(await response.text()).toBe('aaaa-1111\nbbbb-2222\n');
  });

  test('a multipart form post is answered the same file', async () => {
    const form = new FormData();
    form.set('label', 'phone');
    const response = await send(recoveryCodes(asText), {
      headers: { accept: FORM.accept, origin: FORM.origin, referer: FORM.referer },
      body: form,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-disposition')).toStartWith('attachment;');
  });

  test('a hostile filename is neutralised: no path, quote, CR/LF or hidden-file dot survives', async () => {
    const hostile = recoveryCodes((codes) => ({
      ...asText(codes),
      filename: '../../etc/"passwd"\r\nSet-Cookie: x=1;\\..‮txt.exe',
    }));
    const response = await post(hostile, 'label=phone', FORM);
    expect(response.status).toBe(200);
    expect(response.headers.getSetCookie()).toEqual([]);
    const header = response.headers.get('content-disposition') ?? '';
    expect(header).not.toMatch(/[\r\n]/);
    const quoted = /filename="([^"]*)"/.exec(header)?.[1] ?? '';
    const exact = decodeURIComponent(/filename\*=UTF-8''(.*)$/.exec(header)?.[1] ?? '');
    for (const name of [quoted, exact]) {
      expect(name).not.toMatch(/[/\\"\r\n‮]/);
      expect(name).not.toStartWith('.');
    }
    expect(exact).toBe('_.._etc__passwd___Set-Cookie_ x=1__.._txt.exe');
  });

  test('a setRedirect() inside handle still wins, as it does for success, and download never runs', async () => {
    let ran = 0;
    const counted = recoveryCodes((codes) => {
      ran += 1;
      return asText(codes);
    });
    const response = await post(counted, 'label=redirect', FORM);
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toStartWith('/elsewhere');
    expect(ran).toBe(0);
  });

  test('download answering undefined lands on success(output), with its flash, as without it', async () => {
    const response = await post(
      recoveryCodes(() => undefined),
      'label=phone',
      FORM,
    );
    expect(response.status).toBe(303);
    const to = new URL(response.headers.get('location') ?? '', 'http://dev.test');
    expect(`${to.pathname}?saved=${to.searchParams.get('saved')}`).toBe(
      '/settings/security?saved=0',
    );
    expect(answerCookies(response)).toHaveLength(1);
  });

  test('a refusal lands on refusal() with its flash, never a file, and download never runs', async () => {
    let ran = 0;
    const counted = recoveryCodes((codes) => {
      ran += 1;
      return asText(codes);
    });
    const response = await post(counted, 'label=locked', FORM);
    expect(response.status).toBe(303);
    expect(ran).toBe(0);
    const to = new URL(response.headers.get('location') ?? '', 'http://dev.test');
    expect(to.pathname).toBe('/settings/security');
    // `again=1` is refusal()'s own target: the Referer fallback has the same path and no query.
    expect(to.searchParams.get('again')).toBe('1');
    expect(to.searchParams.get(ACTION_ANSWER_PARAM)).toMatch(/^[A-Za-z0-9_-]{12}$/);
    expect(answerCookies(response)).toHaveLength(1);
    expect(response.headers.get('content-disposition')).toBeNull();
  });

  test('a body over NATIVE_DOWNLOAD_MAX_BYTES is X_ACTION_DOWNLOAD_INVALID, a 500, never sent', async () => {
    const huge = recoveryCodes(() => ({
      filename: 'big.txt',
      type: 'text/plain',
      body: 'é'.repeat(NATIVE_DOWNLOAD_MAX_BYTES / 2 + 1),
    }));
    const response = await post(huge, 'label=phone', { ...FORM, accept: 'application/json' });
    // `accept: application/json` with a form body is not a native post: the output answers as JSON.
    expect(response.status).toBe(200);
    faults.length = 0;
    const native = await post(huge, 'label=phone', FORM);
    expect(native.status).toBe(500);
    expect(faults).toEqual(['X_ACTION_DOWNLOAD_INVALID']);
    expect(native.headers.get('content-disposition')).toBeNull();
  });

  test('a type outside NATIVE_DOWNLOAD_TYPES is X_ACTION_DOWNLOAD_INVALID', async () => {
    const html = recoveryCodes(
      () => ({ filename: 'x.html', type: 'text/html', body: '<p>' }) as unknown as NativeDownload,
    );
    faults.length = 0;
    const response = await post(html, 'label=phone', {
      ...FORM,
      accept: 'application/json, text/html',
    });
    expect(response.status).toBe(500);
    expect(faults).toEqual(['X_ACTION_DOWNLOAD_INVALID']);
    expect(response.headers.get('content-disposition')).toBeNull();
  });
});

describe('native download: every other caller', () => {
  test('a fetch of JSON gets the output as data', async () => {
    const response = await post(recoveryCodes(asText), JSON.stringify({ label: 'phone' }), {
      accept: 'application/json',
      'content-type': 'application/json',
      origin: 'http://dev.test',
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-disposition')).toBeNull();
    expect(await response.json()).toEqual({ codes: ['aaaa-1111', 'bbbb-2222'] });
  });

  test('a direct call gets the output, and download is never run', async () => {
    let ran = 0;
    const target = recoveryCodes((codes) => {
      ran += 1;
      return asText(codes);
    });
    expect(await target({ label: 'phone' }, { actor: userActor({ id: 'u1' }) })).toEqual({
      codes: ['aaaa-1111', 'bbbb-2222'],
    });
    expect(ran).toBe(0);
  });
});

describe('safeDownloadName', () => {
  test('keeps an ordinary name, unicode included', () => {
    expect(safeDownloadName('códigos de recuperación.txt', 'text/plain')).toBe(
      'códigos de recuperación.txt',
    );
  });

  test('a name with nothing left is download.<ext> for its type', () => {
    expect(safeDownloadName('', 'text/plain')).toBe('download.txt');
    expect(safeDownloadName('../', 'text/csv')).toBe('download.csv');
    expect(safeDownloadName('\r\n', 'text/markdown')).toBe('download.md');
  });

  test('a lone surrogate becomes _ rather than breaking the header', () => {
    expect(safeDownloadName('a\uD800b.txt', 'text/plain')).toBe('a_b.txt');
  });

  test('a long name is cut, its extension kept', () => {
    const name = safeDownloadName(`${'x'.repeat(500)}.txt`, 'text/plain');
    expect([...name]).toHaveLength(120);
    expect(name).toEndWith('.txt');
  });

  test('a cut name never ends in a space or a dot', () => {
    expect(safeDownloadName(`${'a'.repeat(119)} b`, 'text/plain')).toBe('a'.repeat(119));
    for (const name of [`${'a'.repeat(118)}. b`, `${'a'.repeat(119)}. `, `${'a '.repeat(80)}`]) {
      const cut = safeDownloadName(name, 'text/plain');
      expect([...cut].length).toBeLessThanOrEqual(120);
      expect(cut).not.toMatch(/[\s.]$/);
    }
  });

  test('an extension longer than 16 code points is part of the stem, never copied into it', () => {
    const name = safeDownloadName(`ab.${'e'.repeat(130)}`, 'text/plain');
    expect(name).toBe(`ab.${'e'.repeat(117)}`);
  });

  test('a name that is only _ after the cut, however long, is the fallback', () => {
    expect(safeDownloadName('/'.repeat(121), 'text/csv')).toBe('download.csv');
  });

  test('a long run of spaces is trimmed in linear time', () => {
    const started = performance.now();
    expect(safeDownloadName(`a${' '.repeat(200_000)}`, 'text/plain')).toBe('a');
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe('downloadResponse', () => {
  const refused = (file: unknown): unknown => {
    try {
      downloadResponse('regenerateCodes', file as NativeDownload);
    } catch (error) {
      return error;
    }
    return expect.unreachable('the file was sent');
  };

  test('each file it will not send is X_ACTION_DOWNLOAD_INVALID naming the action', () => {
    for (const file of [
      null,
      { filename: 'a.txt', type: 1n, body: '' },
      { filename: 'a.html', type: 'text/html', body: '' },
      { filename: 'a.txt', type: 'text/plain', body: new Uint8Array(1) },
      { filename: 'a.txt', type: 'text/plain', body: 'x'.repeat(NATIVE_DOWNLOAD_MAX_BYTES + 1) },
    ]) {
      expect(refused(file)).toMatchObject({
        code: 'X_ACTION_DOWNLOAD_INVALID',
        meta: { action: 'regenerateCodes' },
      });
    }
  });

  test('a body of exactly NATIVE_DOWNLOAD_MAX_BYTES is sent', () => {
    const response = downloadResponse('regenerateCodes', {
      filename: 'a.csv',
      type: 'text/csv',
      body: 'x'.repeat(NATIVE_DOWNLOAD_MAX_BYTES),
    });
    expect(response.headers.get('content-length')).toBe(String(NATIVE_DOWNLOAD_MAX_BYTES));
    expect(response.headers.get('content-type')).toBe('text/csv; charset=utf-8');
  });
});

describe('downloadResponse: a refused value is never echoed', () => {
  test('the cause names the kind of a refused type, never its contents', () => {
    try {
      downloadResponse('regenerateCodes', {
        filename: 'a.txt',
        type: { token: 'sk_live_secret' },
        body: '',
      } as unknown as NativeDownload);
    } catch (error) {
      expect(String(Reflect.get(Object(error), 'cause'))).not.toContain('sk_live_secret');
      expect(String(Reflect.get(Object(error), 'cause'))).toContain('(object)');
      return;
    }
    expect.unreachable('the file was sent');
  });
});
