# Unreleased

### Changed

- **Fixes, security fixes included, ship on the latest major only.** Older majors get no more: 32.2.3, 31.63.4 and 30.9.2 are the last releases of 32.x, 31.x and 30.x. The six months of security patches for the previous major are gone. On an older major, run `x upgrade`, one major per run; an advisory names the latest version as the patch. The 90-day window between majors is unchanged ([Stability](https://github.com/developerz-ai/ultimate/wiki/Stability)).
- repository: a pending release note is a bullet in `docs/changelog/unreleased.md`, and `CHANGELOG.md` is only the index. A file under `.changes/` is refused.
