// The `untranslated-string` guard as `x new` emits it, run through the gate's own seam: typed prose
// is refused wherever an app renders it, `apps/*/shared` included.

import { describe, expect, test } from 'bun:test';
import { shippedGuardForms } from './scaffold-guards';
import { shippedGuardFindings, shippedGuardReport } from './shipped-guard-fixture';

const PROSE = 'export const A = () => <p>Hello there</p>;\n';

describe('unit · shipped guard · untranslated-string', () => {
  test('typed prose is refused in site/, app/, shared/ and a package', async () => {
    const findings = await shippedGuardFindings('untranslated-string', {
      'apps/web/site/a.tsx': PROSE,
      'apps/web/app/b.tsx': PROSE,
      'apps/web/shared/c.tsx': PROSE,
      'packages/ui/src/d.tsx': PROSE,
      'apps/web/shared/c.test.tsx': PROSE,
    });
    expect(findings.map((finding) => finding.at?.split(':')[0]).sort()).toEqual([
      'apps/web/app/b.tsx',
      'apps/web/shared/c.tsx',
      'apps/web/site/a.tsx',
      'packages/ui/src/d.tsx',
    ]);
  });

  // A label a screen reader speaks, a tooltip, a placeholder and an alt text are rendered strings
  // too: `aria-label="Download report"` used to pass while the same words between tags did not.
  test('a typed user-facing attribute is refused, and the finding names it', async () => {
    const findings = await shippedGuardFindings('untranslated-string', {
      'apps/web/app/a.tsx': 'export const A = () => <button aria-label="Download report" />;\n',
      'apps/web/app/b.tsx': "export const B = () => <img alt='A red bicycle' src={src} />;\n",
      'apps/web/site/c.tsx': "export const C = () => <input placeholder={'Search posts'} />;\n",
      'apps/web/shared/d.tsx': 'export const D = () => <abbr title="Coordinated time" />;\n',
      'packages/ui/src/e.tsx': 'export const E = () => <div aria-description="Opens a menu" />;\n',
    });
    expect(findings.map((finding) => finding.at?.split(':')[0]).sort()).toEqual([
      'apps/web/app/a.tsx',
      'apps/web/app/b.tsx',
      'apps/web/shared/d.tsx',
      'apps/web/site/c.tsx',
      'packages/ui/src/e.tsx',
    ]);
    const label = findings.find((finding) => finding.at === 'apps/web/app/a.tsx:1');
    expect(label?.cause).toContain('aria-label');
    expect(label?.cause).toContain('Download report');
    expect(label?.fix).toContain("aria-label={t('");
  });

  // `x i18n check` audits catalogs, never pages: it passes with the string still typed, so a fix
  // ending there declares done what this guard still refuses. The guard runs on `boundaries`.
  test('both fixes end with the check that refuses the typed string, never x i18n check', async () => {
    const findings = await shippedGuardFindings('untranslated-string', {
      'apps/web/app/a.tsx': PROSE,
      'apps/web/app/b.tsx': 'export const B = () => <button aria-label="Download report" />;\n',
    });
    expect(findings).toHaveLength(2);
    for (const finding of findings) {
      expect(finding.fix).toEndWith('then: x verify --only boundaries');
      expect(finding.fix).not.toContain('x i18n check');
    }
  });

  // The lookalikes: a t() call, an expression, an empty decorative alt, a token-sized value, an
  // attribute that only ends in a listed name, a variable assignment, and a test file.
  test('a t() call, an expression, a non-text value and a test file are not reported', async () => {
    const findings = await shippedGuardFindings('untranslated-string', {
      'apps/web/app/a.tsx': [
        "export const A = () => <button aria-label={t('app.report.download')} />;",
        'export const B = (p: { label: string }) => <input placeholder={p.label} alt="" />;',
        'export const C = () => <i data-title="Not rendered" title="x" />;',
        "export const D = () => { const title = 'Plain variable'; return title; };",
        '',
      ].join('\n'),
      'apps/web/app/e.test.tsx':
        'export const E = () => <button aria-label="Download report" />;\n',
    });
    expect(findings).toEqual([]);
  });

  test('a code sample and a character reference are not prose; the words beside them are', async () => {
    const findings = await shippedGuardFindings('untranslated-string', {
      'apps/web/site/page.tsx': [
        'export const A = () => <code>bun install</code>;',
        'export const B = () => <kbd>Ctrl</kbd>;',
        'export const C = () => <p>&nbsp;</p>;',
        'export const D = () => <p>&#8212;&#x2014;</p>;',
        'export const E = () => <p>Saved&nbsp;now</p>;',
        'export const F = () => <p>Save &amp; close</p>;',
        'export const G = () => <p>&amp; &lt;&gt; &hellip;</p>;',
        '',
      ].join('\n'),
    });
    expect(findings.map((finding) => finding.at)).toEqual([
      'apps/web/site/page.tsx:5',
      'apps/web/site/page.tsx:6',
    ]);
    // What the reader sees, decoded: the catalog entry an author copies holds the same characters.
    expect(findings[0]?.cause).toContain('"Saved\u00a0now"');
    expect(findings[1]?.cause).toContain('"Save & close"');
    expect(findings[1]?.fix).toContain('"Save & close"');
  });

  /** What the guard lists without failing the gate, one page of lines: `line text`. */
  const reported = async (...lines: readonly string[]) => {
    const report = await shippedGuardReport('untranslated-string', {
      'apps/web/app/page.tsx': `${lines.join('\n')}\n`,
    });
    expect(report.findings).toEqual([]);
    return report.warnings.map(
      (finding) => `${finding.at?.split(':')[1]} ${/string "(.*?)" /.exec(finding.cause)?.[1]}`,
    );
  };

  test('a string typed inside {…} is reported, and fails nothing', async () => {
    expect(
      await reported(
        "export const A = () => <p>{'Total rooms'}</p>;",
        'export const B = () => <p>{`Total rooms`}</p>;',
        "export const C = (p) => <p>{p.url === undefined ? 'Nothing here' : null}</p>;",
        "export const D = (p) => <p>{p.n > 0 ? 'Some rooms' : 'No rooms'}</p>;",
        "export const E = (p) => <p>{p.saved && 'Saved'}{p.name ?? 'Unnamed guest'}</p>;",
        `export const F = (p) => <p>{\`\${p.n} rooms left\`}</p>;`,
        "export const G = (p) => <button aria-label={p.open ? 'Close menu' : t('app.menu.open')} />;",
        "export const H = (p) => <For each={p.rows}>{(row) => <li>{row.done ? 'Done' : null}</li>}</For>;",
      ),
    ).toEqual([
      '1 Total rooms',
      '2 Total rooms',
      '3 Nothing here',
      '4 Some rooms',
      '4 No rooms',
      '5 Saved',
      '5 Unnamed guest',
      '6 \u2026 rooms left',
      '7 Close menu',
      '8 Done',
    ]);
  });

  test('text the closing-tag rule cannot see is reported: an arrow in a tag, a child element', async () => {
    expect(
      await reported(
        'export const A = () => <button onClick={() => save()}>Save changes</button>;',
        'export const B = (p) => <p>Signed in as <b>{p.name}</b></p>;',
      ),
    ).toEqual(['1 Save changes', '2 Signed in as']);
  });

  // The false alarms, each a string in the same place that no reader reads as words of a language.
  test('a class, a key, an id, a unit, a code and an argument are silent', async () => {
    expect(
      await reported(
        "export const A = (p) => <p class={p.on ? 'row is active' : 'row'} id={'main title'}>{p.x}</p>;",
        "export const B = (p) => <p>{t(p.on ? 'app.on' : 'app.off')}{t('app.rooms', { of: 'every room' })}</p>;",
        "export const C = (p) => <p>{p.kind === 'one room' ? t('app.one') : t('app.many')}</p>;",
        `export const D = (p) => <p>{\`\${p.w}px\`}{\`\${p.n} min\`}{\`#\${p.id}\`}{\`\${p.a} / \${p.b}\`}{' '}{'\\u00a0'}</p>;`,
        "export const E = () => <p>{'USD'}{'en-US'}{'v1.2.3'}{'/api/rooms'}{'createdAt'}{'chevron-left'}</p>;",
        "export const F = (p) => <Icon label={p.up ? 'up' : 'down'}>{p.open ? 'check' : 'close'}</Icon>;",
        "export const G = () => <pre><b>{'bun install'}</b></pre>;",
        "export const H = () => <style>{'main { color: inherit }'}</style>;",
        "export const I = (p) => <Row>{(state) => (state ? 'is open' : 'is shut')}</Row>;",
        "export const J = (p) => <p>{/* 'an old label' */}{p.rows['first room']}{['one two']}</p>;",
        "export const K = (p) => <p style={{ 'font-family': 'Open Sans' }} data-title={'any words'}>{p.x}</p>;",
        "export const L = (p) => <p>{p.unit ?? 'kg'}{p.wide ? 'px' : 'rem'}<b>{p.n}</b> km</p>;",
        "export const M = (p) => <td>{p.ok ? 'true' : 'false'}{p.v ?? 'null'}{p.w ?? 'undefined'}</td>;",
        "export const N = (p) => <Kbd>{p.mac ? 'Cmd' : 'Ctrl'}</Kbd>;",
      ),
    ).toEqual([]);
  });

  test('what looks like a tag in the types of a file hides nothing after it', async () => {
    expect(
      await reported(
        'type Pick = <T>(rows: readonly T[]) => T;',
        'const first = <T,>(rows: readonly T[]) => rows[0];',
        'const [state] = createSignal<Record<string, number>>({});',
        'const quoted = /[\'"`<{]/g;',
        "export const A = () => <p>{'Total rooms'}</p>;",
        "export const B = () => <Row<Record<string, number>> of={1}>{'Every room'}</Row>;",
      ),
    ).toEqual(['5 Total rooms', '6 Every room']);
  });

  // `x upgrade` reads a copy's severity off its text: one finding's must not read as the guard's.
  test('the guard still gates: only its new findings are warnings', () => {
    expect(shippedGuardForms('untranslated-string').map((form) => form.severity)).toEqual([
      'error',
    ]);
  });

  // Counted, a listed string would put an app at its baseline over it: red with nothing changed.
  test('a guardBaseline counts what is refused, never what is only listed', async () => {
    const report = await shippedGuardReport('untranslated-string', {
      'x.verify.json': JSON.stringify({ steps: [], guardBaseline: { 'untranslated-string': 1 } }),
      'apps/web/app/a.tsx': PROSE,
      'apps/web/app/b.tsx': "export const B = () => <p>{'Total rooms'}</p>;\n",
    });
    expect(report.findings).toEqual([]);
    expect(report.warnings.map((finding) => finding.at).sort()).toEqual([
      'apps/web/app/a.tsx:1',
      'apps/web/app/b.tsx:1',
    ]);
  });

  test('a string the gate refuses is not reported a second time', async () => {
    const report = await shippedGuardReport('untranslated-string', {
      'apps/web/app/page.tsx':
        "export const A = (p) => <p title={'Every room'}>Total rooms {p.n > 1 ? 'left here' : ''}</p>;\n",
      'apps/web/app/plain.tsx':
        "export const A = (p) => <p title='Every room'>Total rooms {p.n ? 'left here' : ''}</p>;\n",
    });
    const said = (list: typeof report.findings) =>
      list.map((finding) => `${finding.at} ${/string "(.*?)" /.exec(finding.cause)?.[1]}`);
    expect(said(report.findings)).toEqual([
      'apps/web/app/page.tsx:1 Every room',
      'apps/web/app/plain.tsx:1 Total rooms',
      'apps/web/app/plain.tsx:1 Every room',
    ]);
    expect(said(report.warnings)).toEqual([
      'apps/web/app/page.tsx:1 Total rooms',
      'apps/web/app/page.tsx:1 left here',
      'apps/web/app/plain.tsx:1 left here',
    ]);
  });
});
