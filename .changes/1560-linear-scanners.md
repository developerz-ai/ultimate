### Fixed

- Four scanners no longer backtrack on hostile input: `scopeClasses` masks strings, `url()` and comments in one linear pass (an unclosed `/*` or `url(` repeated across a stylesheet rescanned to the end each time), `frameFile` (the policy step's declaration site) peels a frame from its end, and `x shot`'s route slug and `slugify` (migration names) trim by split and join (#1560, #1562, #1570, #1573).
- `x verify`'s budget scan reads `<script>` tags and their `src` and `type` attributes in any case, so a `<SCRIPT>` is charged like a `<script>` (#1572).
