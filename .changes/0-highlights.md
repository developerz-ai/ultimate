### Highlights

- **Set `emailDomains` on every company sign-in you registered (OpenID Connect).** Without it, a first sign-in is refused when its address belongs to an account of another organisation or another provider.
- **Run `x manifest` and commit it.** `x routes` now prints the permission each page asks for, and `x verify` says when a page stops asking for one.
- **A page over its JavaScript budget may need a measured raise.** Pages now keep what a visitor typed, send a form once and survive one failing island, which costs a few kilobytes.
- **A gate that is green over tests that never ran now says so** in its last line, and names the files. Fix them: the next major turns it red.
- An AI agent on your admin no longer sees a column you marked `sensitive` or `hidden`, and a job with `compensates: true` is undone however it ends.
