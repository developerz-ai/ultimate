### Fixed

- `@ultimat3/cli`: under `x dev` a page whose file was deleted is gone at once: the server restarts and
  its address answers 404. Until now the terminal said "reloaded" and the page was served until the next
  start, unless something else restarted it (#2021).
- `@ultimat3/cli`: what a stopped step repeats of a command, or of what it printed, has the password behind
  `-u name:password` cut (`--user`, `-U`, `--proxy-user` and `-uname:password` too), as behind
  `--password`. The user and group of `docker run -u 1000:1000` stay when only flags stand before (#2021).
- `@ultimat3/cli`: with `seo.sitemap.lastmod: 'git'`, a `git log` that fails, as in a repository with no
  commit yet, is said once, with the command that shows why. `x build --target static` left the page
  without a `<lastmod>` and said nothing (#2021).
