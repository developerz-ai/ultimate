import { describe, expect, test } from 'bun:test';
import { secret } from '@ultimat3/core';
import { fakePage } from './driver-fake';
import { clamped, MAX_PAGE_ERROR_CHARS } from './rings';
import {
  blankPasswordFields,
  MIN_REDACTABLE_LENGTH,
  redactSecrets,
  SECRET_PLACEHOLDER,
  safeConsole,
  safeHtml,
  safeNetwork,
  secretBag,
} from './secrets';

const bag = (values: Record<string, string>) =>
  secretBag(Object.keys(values), (name) => values[name]);

const codeOf = async (promise: Promise<unknown>): Promise<string | undefined> => {
  try {
    await promise;
    return undefined;
  } catch (thrown) {
    return (thrown as { code?: string }).code;
  }
};

describe('unit · secrets are names in the definition and values in the worker', () => {
  test('a declared name with no value refuses the run, naming the file to edit', () => {
    let thrown: { code?: string; fix?: string } = {};
    try {
      secretBag(['BANK_PASSWORD'], () => undefined);
    } catch (error) {
      thrown = error as { code?: string; fix?: string };
    }
    expect(thrown.code).toBe('X_ENV_MISSING');
    expect(thrown.fix).toContain('.env.local');
  });

  test('an undeclared name cannot be read — a run resolves only what it declared', () => {
    const secrets = bag({ A: 'one' });
    expect(() => secrets.get('B')).toThrow();
  });

  test('the value is boxed, so printing it renders [redacted]', () => {
    const secrets = bag({ BANK_PASSWORD: 'hunter2' });
    expect(`${String(secrets.get('BANK_PASSWORD'))}`).toBe('[redacted]');
    expect(JSON.stringify({ p: secrets.get('BANK_PASSWORD') })).toBe('{"p":"[redacted]"}');
  });
});

describe('unit · redaction is BY VALUE, not by key name', () => {
  test('a secret in a query string is redacted even though it travels under no known key', () => {
    const secrets = bag({ TOKEN: 'sk-live-abcdef' });
    expect(redactSecrets('GET /orders?key=sk-live-abcdef', secrets)).toBe(
      'GET /orders?key=[redacted]',
    );
  });

  /**
   * The floor was a bare `.length >= 4` with no comment, under a header promising unconditional
   * redaction. It is deliberate — a three-character PIN is a substring of ordinary prose, so
   * redacting one blanks every price, id and timestamp fragment on the page and the artifact
   * becomes undiagnosable — but a hole nobody wrote down is a hole nobody can reason about.
   */
  test('a secret shorter than the floor is NOT redacted, and that is the documented answer', () => {
    const short = 'x'.repeat(MIN_REDACTABLE_LENGTH - 1);
    expect(redactSecrets(`pin ${short}`, bag({ PIN: short }))).toBe(`pin ${short}`);
  });

  test('a secret AT the floor is redacted — the bound is >=, not >', () => {
    const exact = 'x'.repeat(MIN_REDACTABLE_LENGTH);
    expect(redactSecrets(`pin ${exact}`, bag({ PIN: exact }))).toBe(`pin ${SECRET_PLACEHOLDER}`);
  });

  test('the longest secret goes first, so one containing another leaves no tail', () => {
    const secrets = bag({ SHORT: 'abcd', LONG: 'abcd-efgh' });
    expect(redactSecrets('abcd-efgh', secrets)).toBe('[redacted]');
  });

  test('a ring entry cut through a secret keeps no part of it, in any spelling of it', () => {
    const value = 'p/ß w0rd-long-enough';
    const secrets = secretBag(['PASSWORD'], () => value);
    const encoded = encodeURIComponent(value);
    for (const spelling of [value, encoded, encoded.toLowerCase()]) {
      for (let kept = 1; kept < spelling.length; kept += 1) {
        const url = clamped(`${'x'.repeat(MAX_PAGE_ERROR_CHARS - 1 - kept)}${spelling} and on`);
        const [entry] = safeNetwork(
          [{ method: 'GET', url, resourceType: 'document', at: 1 }],
          secrets,
        );
        const whole = `${'x'.repeat(MAX_PAGE_ERROR_CHARS - 1 - kept)}[redacted]…`;
        expect(entry?.url === whole, `${spelling} cut after ${String(kept)}`).toBe(true);
      }
    }
    // A text that is not cut, and one cut elsewhere, end as they did.
    const line = (text: string) => safeConsole([{ level: 'log', text, at: 1 }], secrets)[0]?.text;
    expect(line('ends in p')).toBe('ends in p');
    const elsewhere = clamped('y'.repeat(MAX_PAGE_ERROR_CHARS + 1));
    expect(line(elsewhere)).toBe(elsewhere);
  });

  test.each([
    ['one inside the longer one', ['abcd', 'abcdEFGH'], 'abcdEF'],
    ['one at the end of which the other begins', ['wxyzab', 'abQQQQ'], 'wxyzab'],
    ['the longer one, cut in its second half', ['cdEF', 'abcdEFGH'], 'abcdEFG'],
  ])('a ring entry cut through two secrets keeps no part of either: %s', (_what, values, left) => {
    const secrets = bag(Object.fromEntries(values.map((value, index) => [`S${index}`, value])));
    const pad = '-'.repeat(MAX_PAGE_ERROR_CHARS - 1 - left.length);
    const [line] = safeConsole([{ level: 'log', text: `${pad}${left}…`, at: 1 }], secrets);
    expect(line?.text.slice(pad.length)).toBe('[redacted]…');
  });

  test('a page that writes the mark of a cut itself hides nothing behind it, nor in it', () => {
    const secrets = bag({ PIN: '1234' });
    expect(redactSecrets('failed... (1234 more characters)', secrets)).toBe(
      'failed... ([redacted] more characters)',
    );
    const text = `${'-'.repeat(MAX_PAGE_ERROR_CHARS - 6)}1234 …`;
    expect(redactSecrets(text, secrets)).toBe(text.replace('1234', '[redacted]'));
  });

  test('a value that is little more than escapes is found in either case of them', () => {
    const secrets = bag({ KEY: '%2F%20' });
    for (const text of ['k=%2F%20&', 'k=%2f%20&']) {
      expect(redactSecrets(text, secrets)).toBe('k=[redacted]&');
    }
  });

  test('secrets that overlap leave neither tail, those side by side are two', () => {
    const secrets = bag({ A: 'abcdef', B: 'defghi', C: 'aaaa' });
    expect(redactSecrets('<abcdefghi> <defghiabcdef> <aaaaaa>', secrets)).toBe(
      '<[redacted]> <[redacted][redacted]> <[redacted]>',
    );
  });

  test('a password field is blanked structurally, whatever the value was', () => {
    expect(blankPasswordFields('<input type="password" value="hunter2" name="p">')).toBe(
      '<input type="password" value="" name="p">',
    );
  });

  test("attribute ORDER is the site's choice — value before type is blanked too", () => {
    // The whole finding: `saveFailureArtifact` writes `page.html()` to object storage on every
    // failed run, so a server-rendered password on a reversed-attribute form was durably kept.
    expect(blankPasswordFields('<input value="hunter2" type="password">')).toBe(
      '<input value="" type="password">',
    );
    expect(blankPasswordFields('<input name="p" value="hunter2" type=password >')).toBe(
      '<input name="p" value="" type=password >',
    );
    expect(blankPasswordFields("<input value='hunter2' type='password'>")).toBe(
      '<input value="" type=\'password\'>',
    );
  });

  test('a quoted `>` before type=password still blanks the value', () => {
    // The tag ends where HTML ends it: a `>` inside a quoted value is that value's text.
    expect(
      blankPasswordFields('<input pattern="(?=.*>)" type="password" value="hunter2secret">'),
    ).toBe('<input pattern="(?=.*>)" type="password" value="">');
    expect(blankPasswordFields("<input title='a>b' type=password value=hunter2secret>")).toBe(
      '<input title=\'a>b\' type=password value="">',
    );
    // A quote inside an UNQUOTED value opens nothing, so the tag still ends at its `>`.
    expect(
      blankPasswordFields("<input title=it's type=password value=hunter2secret><b>'</b>"),
    ).toBe('<input title=it\'s type=password value=""><b>\'</b>');
    // Cut off mid-value: no `>` ever closes it, and the value is blanked all the same.
    expect(blankPasswordFields('<p>x</p><input type=password value="hunter2secret')).not.toContain(
      'hunter2secret',
    );
  });

  test('finding the tags stays linear on a page of unterminated ones', () => {
    for (const hostile of ['<input "'.repeat(100_000), '<input '.repeat(100_000)]) {
      const started = performance.now();
      blankPasswordFields(hostile);
      expect(performance.now() - started).toBeLessThan(1000);
    }
  });

  test('a non-password input keeps its value — the blank is structural, not a sweep', () => {
    expect(
      blankPasswordFields('<input value="ada" type="text"><input value="x" name="passwordish">'),
    ).toBe('<input value="ada" type="text"><input value="x" name="passwordish">');
  });

  test('safeHtml does both passes', () => {
    const secrets = bag({ P: 'hunter2' });
    expect(safeHtml('<input type=password value=hunter2><b>hunter2</b>', secrets)).toBe(
      '<input type=password value=""><b>[redacted]</b>',
    );
  });
});

describe('unit · a screenshot of a filled login form is a live leak', () => {
  const LOGIN = '<form><input id="p" type="password"><button id="go">Go</button></form>';

  test('a pixel capture is REFUSED once a secret has been typed into the page', async () => {
    const page = fakePage(LOGIN);
    // Before: fine. The refusal is about what is on the page, not about the page.
    expect((await page.screenshot()).byteLength).toBeGreaterThan(0);
    await page.type('#p', secret('hunter2', 'BANK_PASSWORD'));
    expect(await codeOf(page.screenshot())).toBe('X_SCRAPE_SECRET_EXPOSED');
    expect(await codeOf(page.pdf())).toBe('X_SCRAPE_SECRET_EXPOSED');
  });

  test('a plain string does not taint the page — only a Secret does', async () => {
    const page = fakePage(LOGIN);
    await page.type('#p', 'not-a-secret');
    expect((await page.screenshot()).byteLength).toBeGreaterThan(0);
  });

  test('page.html() stays available, redacted — the artifact you actually want on a failure', async () => {
    const secrets = bag({ BANK_PASSWORD: 'hunter2' });
    const page = fakePage(LOGIN, { context: { secrets } });
    await page.type('#p', secrets.get('BANK_PASSWORD'));
    const html = await page.html();
    expect(html).not.toContain('hunter2');
  });
});
