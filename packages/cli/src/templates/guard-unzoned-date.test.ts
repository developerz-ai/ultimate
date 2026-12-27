// The `unzoned-date` guard as `x new` emits it, run through the gate's own seam. The slipping forms
// (K18) are here: `timeZoneName` is not a zone, and `.toDateString()` / `.toTimeString()` format in
// the host's zone with no option to pass one. The rule's own cases ship beside it, in the app.

import { describe, expect, test } from 'bun:test';
import { shippedGuardFindings } from './shipped-guard-fixture';

const PAGE = 'apps/web/app/dashboard/page.tsx';

const findingsFor = (line: string) => shippedGuardFindings('unzoned-date', { [PAGE]: `${line}\n` });

describe('unit · shipped guard · unzoned-date', () => {
  test('timeZoneName with no timeZone is still unzoned', async () => {
    const findings = await findingsFor(
      "export const shown = (at: Date) => at.toLocaleString('en-US', { timeZoneName: 'short' });",
    );
    expect(findings.map((finding) => finding.code)).toEqual(['X_UNZONED_DATE']);
    const quoted = await findingsFor(
      "export const q = (at: Date) => at.toLocaleString('en-US', { 'timeZoneName': 'short' });",
    );
    expect(quoted.map((finding) => finding.code)).toEqual(['X_UNZONED_DATE']);
  });

  test('toDateString and toTimeString are refused, and the fix names the zoned call', async () => {
    const date = await findingsFor('export const d = (at: Date) => at.toDateString();');
    expect(date.map((finding) => finding.code)).toEqual(['X_UNZONED_DATE']);
    expect(date[0]?.fix).toContain("toLocaleDateString(currentLocale(), { timeZone: 'UTC' })");
    const time = await findingsFor('export const t = (at: Date) => at.toTimeString ();');
    expect(time.map((finding) => finding.code)).toEqual(['X_UNZONED_DATE']);
    expect(time[0]?.fix).toContain("toLocaleTimeString(currentLocale(), { timeZone: 'UTC' })");
    // It takes no options, whatever it is handed: the zone cannot go into them.
    const handed = await findingsFor('export const h = (at: Date) => at.toDateString(undefined);');
    expect(handed[0]?.fix).toBe(String(date[0]?.fix));
    // The lookup is by method name: `toLocaleString` must not resolve off a prototype.
    const bare = await findingsFor(
      "export const n = (count: number) => count.toLocaleString('en');",
    );
    expect(bare[0]?.fix).toContain('Intl.NumberFormat');
  });

  // Replaced by the fix's own call, a 24-hour clock in the reader's language became the process's.
  test('what the call already passes is kept: the fix is the zone to add', async () => {
    const fixOf = async (call: string): Promise<string> =>
      (await findingsFor(`export const t = (at: Date) => ${call};`))[0]?.fix ?? '';
    for (const call of [
      "at.toLocaleTimeString('en', { hour12: false })",
      'at.toLocaleDateString(row.locale, {\n  dateStyle: pick(a, b),\n})',
      "at.toLocaleDateString('en', {})",
      "new Intl.DateTimeFormat('en', { timeZoneName: 'short' }).format(at)",
    ]) {
      const fix = await fixOf(call);
      expect(fix).toStartWith("timeZone: 'UTC',   // into the options ");
      expect(fix).not.toContain('currentLocale');
    }
    for (const call of ["at.toLocaleDateString('en')", 'at.toLocaleTimeString(undefined, )']) {
      const fix = await fixOf(call);
      expect(fix).toStartWith("{ timeZone: 'UTC' }   // after the locale ");
      expect(fix).not.toContain('currentLocale');
    }
    expect(await fixOf("at.toLocaleDateString('en', undefined)")).toStartWith(
      "{ timeZone: 'UTC' }   // in place of the undefined toLocaleDateString is passed in ",
    );
    // Split at a comma or a `)` of a string, and printed again, the reader's own call was broken.
    for (const passed of [
      "'en', options",
      "'en', pick('a  b')",
      "'en', pick(')')",
      "'en', short ? { hour12: true } : { hour12: false }",
      "region === 'a,b' ? 'en' : 'es', options",
      "pick(a, b), { style: '}' } as const",
      'pick(a, b)',
    ]) {
      expect(await fixOf(`at.toLocaleDateString(${passed})`), passed).toBe(
        `set timeZone: 'UTC' in the options toLocaleDateString takes second in ${PAGE}, and pass { timeZone: 'UTC' } there where it is given none, or the IANA zone it is meant in. Then: x verify --only boundaries`,
      );
    }
    // A number formats with the arguments it has, and no zone among them.
    expect(await fixOf("count.toLocaleString('en', { style: 'percent' })")).toContain(
      'new Intl.NumberFormat(',
    );
    // Its own form is code as well, with `n` for the number: a `…` in it does not parse.
    const [, number = ''] = /n → (.+?) instead/.exec(await fixOf('n.toLocaleString()')) ?? [];
    expect(number).toBe('new Intl.NumberFormat(currentLocale()).format(n)');
  });

  test('a zone written as a key, a shorthand or beside timeZoneName satisfies it', async () => {
    for (const zoned of [
      "export const a = (at: Date) => at.toLocaleString('en', { timeZone: 'UTC' });",
      "export const b = (at: Date, timeZone: string) => at.toLocaleString('en', { timeZone });",
      "export const c = (at: Date, timeZone: string) => new Intl.DateTimeFormat('en', { timeZone, hour: 'numeric' }).format(at);",
      "export const d = (at: Date) => at.toLocaleString('en', { timeZoneName: 'short', timeZone: 'UTC' });",
      'export const e = (at: Date) => at.toISOString();',
      "export const f = (at: Date) => at.toLocaleString('en', { 'timeZone': 'UTC' });",
      'export const g = (at: Date) => at.toLocaleString("en", { "timeZone": "UTC" });',
      "export const h = (at: Date) => new Intl.DateTimeFormat('en', { 'timeZone' : zone }).format(at);",
    ]) {
      expect(await findingsFor(zoned)).toEqual([]);
    }
  });

  test('reading the host zone through resolvedOptions() formats nothing; .format( still does', async () => {
    for (const read of [
      'export const z = Intl.DateTimeFormat().resolvedOptions().timeZone;',
      'export const z = new Intl.DateTimeFormat().resolvedOptions().timeZone;',
      "export const z = new Intl.DateTimeFormat('en')\n  .resolvedOptions().timeZone;",
    ]) {
      expect(await findingsFor(read)).toEqual([]);
    }
    for (const formatted of [
      "export const s = (at: Date) => new Intl.DateTimeFormat('en').format(at);",
      "export const p = (at: Date) => Intl.DateTimeFormat('en').formatToParts(at);",
    ]) {
      expect((await findingsFor(formatted)).map((finding) => finding.code)).toEqual([
        'X_UNZONED_DATE',
      ]);
    }
  });

  // Parked for next (scripts/lib/next-breaks-list.ts): a key holding nothing still reads as zoned.
  test('timeZone: undefined is not reported on main', async () => {
    const findings = await findingsFor(
      "export const a = (at: Date) => at.toLocaleString('en', { timeZone: undefined });",
    );
    expect(findings).toEqual([]);
  });

  test('the finding is anchored at the line', async () => {
    const findings = await findingsFor('export const d = (at: Date) => at.toDateString();');
    expect(findings.map((finding) => finding.at)).toEqual([`${PAGE}:1`]);
  });
});
