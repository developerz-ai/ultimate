// The major window, against fixture changelogs: v31 opens the clock and is never refused, a major
// inside 90 days of the previous one is, a recorded advisory lets one through, and the date a
// window opens on is derived from the dated section heading, never kept by hand.

import { describe, expect, test } from 'bun:test';
import { type Changelog, parseChangelog } from './changelog-sections';
import {
  addDays,
  majorWindowFindings,
  nextMajorWindow,
  outsideWindowResult,
  recordedException,
  securityLines,
  WINDOW_OPENS_AT_MAJOR,
  withSecurityException,
} from './major-window';

const text = (...sections: readonly string[]): string =>
  ['# Changelog', '', '# Unreleased', '', '- a pending fix.', '', ...sections].join('\n');
const changelog = (...sections: readonly string[]): Changelog => parseChangelog(text(...sections));
const V31 = '## 31.0.0 - 2026-11-10\n\n### Highlights\n\n- one major\n';
const V30 = '## 30.0.0 - 2026-10-25\n\n- a floor\n';

describe('unit · major-window · the 90-day rule', () => {
  test('v31 passes even ten days after v30: the clock starts there', () => {
    expect(
      majorWindowFindings({ version: '31.0.0', changelog: changelog(V30), today: '2026-11-04' }),
    ).toEqual([]);
  });

  test('v32 ten days after v31 is refused, naming the date the window opens', () => {
    const [finding, ...rest] = majorWindowFindings({
      version: '32.0.0',
      changelog: changelog(V31, V30),
      today: '2026-11-20',
    });
    expect(rest).toEqual([]);
    expect(finding?.code).toBe('X_RELEASE_MAJOR_WINDOW');
    expect(finding?.cause).toContain('10 day(s) after 31.0.0');
    expect(finding?.cause).toContain('2027-02-08');
    expect(finding?.fix).toStartWith('bun run scripts/release.ts --bump major --security ');
  });

  test('the 33.0.0 ruling excuses 33.0.0 alone, and only while its line is recorded', () => {
    const ruling =
      '> **Owner release exception:** Ship Ultimate 33.0.0 for Bun 1.5.0 (2026-12-20).';
    const v32 = changelog('## 32.0.0 - 2026-12-09', V31);
    const codes = (version: string, log: ReturnType<typeof parseChangelog>) =>
      majorWindowFindings({ version, changelog: log, today: '2026-12-20' }).map((one) => one.code);
    expect(codes('33.0.0', v32)).toEqual(['X_RELEASE_MAJOR_WINDOW']);
    const pending = parseChangelog(
      text('## 32.0.0 - 2026-12-09', V31).replace('- a pending fix.', ruling),
    );
    expect(codes('33.0.0', pending)).toEqual([]);
    const shipped = changelog(`## 33.0.0 - 2026-12-20\n\n${ruling}\n\n## 32.0.0 - 2026-12-09`, V31);
    expect(codes('33.0.0', shipped)).toEqual([]);
    const other = changelog(
      `## 34.0.0 - 2026-12-21\n\n${ruling}\n\n## 33.0.0 - 2026-12-20\n\n${ruling}\n\n## 32.0.0 - 2026-12-09`,
      V31,
    );
    expect(codes('34.0.0', other)).toEqual(['X_RELEASE_MAJOR_WINDOW']);
    const misplaced = changelog(
      `## 34.0.0 - 2026-12-21\n\n${ruling}\n\n## 33.0.0 - 2026-12-20\n\n## 32.0.0 - 2026-12-09`,
      V31,
    );
    expect(codes('33.0.0', misplaced)).toEqual(['X_RELEASE_MAJOR_WINDOW']);
  });

  test('the owner ruling applies only to 32.0.0 before and after promotion', () => {
    const ruling = '> **Owner release exception:** Ship Ultimate 32.0.0 for Solid 2 (2026-12-08).';
    const pending = parseChangelog(text(V31).replace('- a pending fix.', ruling));
    const shipped = changelog(`## 32.0.0 - 2026-12-09\n\n${ruling}`, V31);
    expect(
      majorWindowFindings({ version: '32.0.0', changelog: pending, today: '2026-12-09' }),
    ).toEqual([]);
    expect(
      majorWindowFindings({ version: '32.0.0', changelog: shipped, today: '2026-12-09' }),
    ).toEqual([]);
    expect(
      majorWindowFindings({ version: '33.0.0', changelog: shipped, today: '2027-03-08' }).map(
        (one) => one.code,
      ),
    ).toEqual(['X_RELEASE_MAJOR_WINDOW']);
    expect(
      majorWindowFindings({ version: '33.0.0', changelog: shipped, today: '2027-03-09' }),
    ).toEqual([]);
  });

  test('a valid advisory id lets a major through inside the window', () => {
    expect(
      majorWindowFindings({
        version: '32.0.0',
        changelog: changelog(V31),
        today: '2026-11-20',
        security: 'GHSA-2c8m-p4fq-w9xr',
      }),
    ).toEqual([]);
  });

  test('an id that is no advisory is refused, not recorded', () => {
    const findings = majorWindowFindings({
      version: '32.0.0',
      changelog: changelog(V31),
      today: '2026-11-20',
      security: 'urgent',
    });
    expect(findings.map((finding) => finding.code)).toEqual(['X_RELEASE_MAJOR_WINDOW']);
    expect(findings[0]?.cause).toContain('is not a GitHub advisory or CVE id');
  });

  test('90 days opens the window, 91 is past it, 89 is not', () => {
    const at = (today: string) =>
      majorWindowFindings({ version: '32.0.0', changelog: changelog(V31), today }).length;
    expect(at(addDays('2026-11-10', 89))).toBe(1);
    expect(at(addDays('2026-11-10', 90))).toBe(0);
    expect(at(addDays('2026-11-10', 91))).toBe(0);
  });

  test('minors, patches and prereleases are never windowed', () => {
    for (const version of ['31.1.0', '31.0.1', '32.0.0-next.1']) {
      expect(
        majorWindowFindings({ version, changelog: changelog(V31), today: '2026-11-11' }),
      ).toEqual([]);
    }
  });

  test('a major above 31 with no dated major below it is refused, never assumed open', () => {
    const findings = majorWindowFindings({
      version: '32.0.0',
      changelog: changelog('## 31.0.0\n\n- undated\n'),
      today: '2027-06-01',
    });
    expect(findings.map((finding) => finding.code)).toEqual(['X_RELEASE_MAJOR_WINDOW']);
  });

  test('a released section is judged by its own date and its own recorded advisory', () => {
    const v32 = '## 32.0.0 - 2026-11-20\n\n### Highlights\n\n- fast\n';
    expect(
      majorWindowFindings({
        version: '32.0.0',
        changelog: changelog(v32, V31),
        today: '2027-09-01',
      }),
    ).toHaveLength(1);
    const excused = parseChangelog(
      withSecurityException(text(v32, V31), '32.0.0', 'CVE-2026-12345'),
    );
    expect(recordedException(excused, '32.0.0')).toBe('CVE-2026-12345');
    expect(
      majorWindowFindings({ version: '32.0.0', changelog: excused, today: '2027-09-01' }),
    ).toEqual([]);
  });
});

// The 2026-11-09 ruling (wiki/Stability.md): the window counts from v31, so v31 ships inside 90
// days of v30 (2026-11-07, the real heading) and the first major it refuses is v32.
describe('unit · major-window · the clock starts at v31', () => {
  const REAL_V30 = '## 30.0.0 - 2026-11-07\n\n### Highlights\n\n- the last pre-window major\n';
  const CUT_V31 = '## 31.0.0 - 2026-11-30\n\n### Highlights\n\n- the final major\n';

  test('v31 cut 23 days after v30 passes, as a bump and as a released section', () => {
    const bump = { version: '31.0.0', changelog: changelog(REAL_V30), today: '2026-11-30' };
    expect(majorWindowFindings(bump)).toEqual([]);
    const released = { ...bump, changelog: changelog(CUT_V31, REAL_V30), today: '2027-01-01' };
    expect(majorWindowFindings(released)).toEqual([]);
  });

  test('v30 opens no window: nothing waits on it', () => {
    expect(nextMajorWindow(changelog(REAL_V30))).toBeUndefined();
  });

  test('v32 inside 90 days of v31 is refused, naming the day the window opens', () => {
    const findings = majorWindowFindings({
      version: '32.0.0',
      changelog: changelog(CUT_V31, REAL_V30),
      today: '2027-02-27',
    });
    expect(findings.map((one) => one.code)).toEqual(['X_RELEASE_MAJOR_WINDOW']);
    expect(findings[0]?.cause).toContain('89 day(s) after 31.0.0');
    expect(findings[0]?.cause).toContain('2027-02-28');
    expect(nextMajorWindow(changelog(CUT_V31, REAL_V30))?.opensOn).toBe('2027-02-28');
  });
});

describe('unit · major-window · when the next window opens', () => {
  test('the newest major from 31 on, plus 90 days', () => {
    expect(nextMajorWindow(changelog(V31, V30))).toEqual({
      after: '31.0.0',
      on: '2026-11-10',
      opensOn: '2027-02-08',
    });
  });

  test('no window before v31 ships', () => {
    expect(nextMajorWindow(changelog(V30))).toBeUndefined();
  });

  test('the recorded line sits under the heading, once, and never in another section', () => {
    const once = withSecurityException(text(V31, V30), '31.0.0', 'CVE-2026-1');
    expect(withSecurityException(once, '31.0.0', 'CVE-2026-1')).toBe(once);
    expect(recordedException(parseChangelog(once), '30.0.0')).toBeUndefined();
    expect(once).toContain('Security exception');
    expect(once).toContain('### Highlights');
    expect(once).toContain('## 31.0.0');
    expect(once.indexOf('Security exception')).toBeGreaterThan(once.indexOf('## 31.0.0'));
    expect(once.indexOf('Security exception')).toBeLessThan(once.indexOf('### Highlights'));
  });
});

describe('unit · major-window · what the bump prints', () => {
  test('no finding is no refusal: the bump carries on', () => {
    expect(outsideWindowResult([], { version: '31.0.0', current: '30.4.0' })).toBeUndefined();
  });

  test('a finding is the refusal: not ok, the version named, the findings carried', () => {
    const finding = { code: 'X_RELEASE_MAJOR_WINDOW', cause: 'too soon', fix: 'wait' };
    const refused = outsideWindowResult([finding], { version: '32.0.0', current: '31.2.0' });
    expect(refused?.ok).toBe(false);
    expect(refused?.summary).toContain('refusing to release 32.0.0');
    expect(refused?.findings).toEqual([finding]);
    expect(refused?.data).toEqual({ version: '32.0.0', current: '31.2.0' });
  });

  test('a --security bump says where the advisory went and what the commit owes', () => {
    expect(securityLines('32.0.0', undefined)).toEqual([]);
    expect(securityLines('32.0.0', 'CVE-2026-1234')).toEqual([
      '  security  CVE-2026-1234 recorded under "## 32.0.0"; the commit body carries "Security-Exception: CVE-2026-1234"',
    ]);
    expect(withSecurityException('# Changelog\n', '32.0.0', undefined)).toBe('# Changelog\n');
  });
});

// Audit finding: a major line opened at anything but X.0.0 (`--version 32.1.0` cut from 31.x)
// bypassed the window, because only an exact X.0.0 was read as a major.
describe('unit · major-window · a major is the first release of a new major line', () => {
  const V31_5 = '## 31.0.0 - 2026-11-05\n\n### Highlights\n\n- one\n';

  test('32.1.0 and 32.0.1 opening the 32 line inside the window are refused', () => {
    for (const version of ['32.1.0', '32.0.1']) {
      expect(
        majorWindowFindings({ version, changelog: changelog(V31_5), today: '2026-11-10' }).map(
          (one) => one.code,
        ),
      ).toEqual(['X_RELEASE_MAJOR_WINDOW']);
    }
  });

  test('a released `## 32.1.0` opening its line is judged by its own date', () => {
    const v32 = '## 32.1.0 - 2026-11-10\n\n### Highlights\n\n- fast\n';
    expect(
      majorWindowFindings({
        version: '32.1.0',
        changelog: changelog(v32, V31_5),
        today: '2027-09-01',
      }),
    ).toHaveLength(1);
  });

  test('a later release in an open line is a minor, never windowed', () => {
    const v32 = '## 32.0.0 - 2027-02-03\n\n### Highlights\n\n- ok\n';
    expect(
      majorWindowFindings({
        version: '32.1.0',
        changelog: changelog(v32, V31_5),
        today: '2027-02-04',
      }),
    ).toEqual([]);
  });

  test('the next window counts from the first release of the newest line', () => {
    const v31_1 = '## 31.1.0 - 2026-11-20\n\n### Highlights\n\n- minor\n';
    expect(nextMajorWindow(changelog(v31_1, V31_5))?.after).toBe('31.0.0');
  });
});

// CLAUDE.md and the release-due brief said "from v30" for weeks after the 2026-11-09 ruling moved
// the clock to v31: every page that states the opening major is held to the constant.
describe('unit · every page stating where the window opens names WINDOW_OPENS_AT_MAJOR', () => {
  const PAGES = ['CLAUDE.md', '.dz/briefs/release-due.md', 'wiki/Stability.md'] as const;
  const OPENS = /from v(\d+)[,:]? (?:at most )?one major/gi;

  test('each page states it, and states the constant', async () => {
    const { repoRoot } = await import('./run');
    for (const page of PAGES) {
      const body = await Bun.file(`${repoRoot()}/${page}`).text();
      const stated = [...body.matchAll(OPENS)].map((match) => Number(match[1]));
      expect({ page, stated: stated.length > 0 }).toEqual({ page, stated: true });
      expect({ page, stated }).toEqual({ page, stated: stated.map(() => WINDOW_OPENS_AT_MAJOR) });
    }
  });
});
