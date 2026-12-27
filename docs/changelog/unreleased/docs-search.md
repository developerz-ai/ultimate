### Changed

- **`@ultimat3/cli`: the MCP tool `docs.search` no longer hands an agent a whole long wiki page.** A page over 24,000 characters is answered with its opening, `truncated: true` and `sections`, the topic of every section; each of them, asked for by name, is answered whole. What an opening over the limit has left is on that list too (`wiki.Upgrading#opening-2`). `Upgrading` was 688 kB, about 170,000 tokens, and is 32 kB. `x docs` in a terminal prints the page whole, as before.
- `@ultimat3/cli`: `x docs` answers a question about signing in: `sign-in` and `log in` are read as one word, and a question that is a command line (`x g sign-in`, `x tasks run`) is answered by the page that says to run it. The wiki has a heading for the sign-in page and one for the first user.
