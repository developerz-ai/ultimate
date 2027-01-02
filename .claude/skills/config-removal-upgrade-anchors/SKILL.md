---
name: config-removal-upgrade-anchors
description: Skill documenting config removal upgrade anchor alignment for Ultimate framework config keys removed across major versions.
---
# Config Removal Upgrade Anchors

## Purpose

When a config key is removed in a major version of the Ultimate framework, apps upgrading from earlier majors need clear, deterministic upgrade instructions — "anchors" — that tell them exactly what to delete and what replaces it. This skill documents how to align those upgrade anchors across the framework's config removal system.

## When to Apply

Use this skill when:

1. A new `RemovedConfigKey` entry is added to `packages/core/src/config-removed.ts` `REMOVED_CONFIG_KEYS`
2. An existing removed key's `removedIn` version or `instead` instruction needs updating
3. The upgrade section/walkthrough for a major needs its anchor points verified against the config removal table

## Core Concepts

### Upgrade Anchor

An **upgrade anchor** is a named reference point in the upgrade walkthrough that maps a removed config key to:

- The major version that removed it (`removedIn`)
- The replacement instruction (`instead`)
- The upgrade page section (`removedKeyUpgradePage`)
- The fix command (`removedKeyFix`)

Anchors ensure that every caller of `refuseRemovedKeys`, `removedKeyIssue`, or `removedKeyFix` produces consistent, version-correct output.

### Anchor Alignment

**Anchor alignment** means that for any given config key path and any given target major version:

1. The `removedIn` version is a valid prior major (recorded in `RECORDED_FROM` or derived as `${major-1}.x`, unless RECORDED_FROM overrides the source label: 3→2.0.0, 4→3.0.0, 5→4.1.0). This source label is what the CLI upgrader uses to generate the upgrade walkthrough heading.
2. The `instead` instruction is the canonical replacement from the `RemovedConfigKey` row
3. The upgrade page anchor (`#<slug>`) resolves to the correct section on wiki.Upgrading.md
4. The `fix:` emitted by `ConfigInvalidError` contains the exact `delete <path> from app.config.ts` instruction plus the upgrade page reference

If any of these four conditions fail, the anchor is misaligned and the upgrade walkthrough will point the app to wrong or missing instructions.

## Procedure

### 1. Add or Update a RemovedConfigKey Entry

When adding a new removed key:

```typescript
'new.key.path': {
  removedIn: '31.0.0',
  instead: 'the app declares X from @ultimat3/whatever — see wiki/Upgrading#new-key-entry-by-entry',
},
```

Then verify the `removedIn` format matches `/^\d+\.0\.0$/`.

### 2. Verify the Upgrade Section Anchor

Run `upgradeSectionFor(major)` and confirm:

- `title` follows the pattern `${from} → ${major}.0.0, entry by entry`
- `url` resolves to `https://github.com/developerz-ai/ultimate/wiki/Upgrading#<slug>-entry-by-entry`
- `local` resolves to `wiki.Upgrading#<slug>-entry-by-entry`

The slug is derived by lowercasing, removing non-alphanumerics, replacing spaces with hyphens.

### 3. Verify the Upgrade Page Resolution

Call `removedKeyUpgradePage('31.0.0')` and confirm it returns the correct URL from `upgradeSectionFor(31)`.

### 4. Verify the Fix Instruction

Call `removedKeyFix('new.key.path')` and confirm the output contains:

- `delete new.key.path from app.config.ts`
- The upgrade page section reference `. Upgrading 31: https://...`

### 5. Run the Test Suite

Execute the existing tests:

```bash
bun test ./packages/core/src/config-removed.test.ts
```

All tests must pass, including the wiki heading targets test that cross-references every removed key against the actual wiki page.

### 6. Update Wiki Anchors (if needed)

If `removedKeyUpgradePage` returns a URL whose fragment does not exist on wiki/Upgrading.md, add the corresponding heading anchor there. The wiki uses GitHub-flavored markdown heading slug generation (same algorithm as the skill's `wikiHeadingTargets`).

## Alignment Checklist

| Check | When it applies | How to verify |
|---|---|---|
| `removedIn` format | New or updated key | Regex `/^\d+\.0\.0$/` |
| `upgradeSectionFor` title/url/local | Any major > 3 | Run `bun run x -- verify` or `bun test ./packages/core/src/config-removed.test.ts` |
| `removedKeyUpgradePage` URL | Any key removed in a recorded major | Call the function and inspect output |
| `removedKeyFix` output content | Any key | Inspect the string output |
| Wiki heading exists | After any anchor change | Open wiki/Upgrading.md and verify the heading fragment |

## Pitfalls

- **Drift between REMOVED_CONFIG_KEYS and the wiki**: Every change to a removed key or its `removedIn` version must be mirrored on wiki/Upgrading.md, or `removedKeyUpgradePage` will point to a missing anchor and the upgrade walkthrough will break.

- **Wrong `removedIn` major**: If `removedIn` is set to a major that hasn't had its upgrade section generated yet (no entry in `RECORDED_FROM`), `upgradeSectionFor` will derive from `${major-1}.x` — verify this is intentional. The CLI upgrader uses this derived label when RECORDED_FROM does not override. RECORDED_FROM overrides the source label: 3→2.0.0, 4→3.0.0, 5→4.1.0

- **`instead` too short**: The test at line 142 of `config-removed.test.ts` asserts `row.instead.length > 20`. If the replacement instruction is shorter, the test will fail.

- **Hand-editing the lockfile equivalent**: Do not manually edit `REMOVED_CONFIG_KEYS` without going through the full procedure — the table is the source of truth for all upgrade anchors.

## Example

Adding `jobs.driver` removal in 5.0.0:

```typescript
'jobs.driver': {
  removedIn: '5.0.0',
  instead:
    'nothing read it and boot always built Postgres; the driver is the jobs adapter port — export const runtime = { jobs: postgresJobDriver({ executor }) } in apps/<app>/runtime.ts (postgresJobDriver from @ultimat3/jobs)',
},
```

After adding:

1. `removedKeyFix('jobs.driver')` → `delete jobs.driver from app.config.ts — nothing read it and boot always built Postgres; the driver is the jobs adapter port — export const runtime = { jobs: postgresJobDriver({ executor }) } in apps/<app>/runtime.ts (postgresJobDriver from @ultimat3/jobs). Upgrading 5: https://github.com/developerz-ai/ultimate/wiki/Upgrading#5-0-0-entry-by-entry`

2. `removedKeyUpgradePage('5.0.0')` → `https://github.com/developerz-ai/ultimate/wiki/Upgrading#5-0-0-entry-by-entry`

3. Run `bun test ./packages/core/src/config-removed.test.ts` → all green

## Version Matrix

| Major | First removal | Anchors aligned |
|---|---|---|
| 25.0.0 | locales, defaultLocale, defaultTimeZone, defaultCurrency, theme.tokens | ✅ |
| 5.0.0 | jobs.driver | ✅ |
| 8.0.0 | pwa.installPrompt, auth.afterSignInPath, ai.modelEnv | ✅ |
| 9.0.0 | cache.driver, cache.urlEnv | ✅ |
| 10.0.0 | realtime.tier | ✅ |
| 31.0.0 | realtime.transport, realtime.urlEnv | ✅ |

*Anchors are aligned when all four conditions (removedIn format, upgrade section, upgrade page, fix instruction) are verified after a change.*