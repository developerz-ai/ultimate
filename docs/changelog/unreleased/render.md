### Fixed

- `@ultimat3/render`: Back to a page that was left by a full load while a soft visit was still on its way
  stays on that page. The browser can keep a page whole for the back button, its requests with it, so the
  page came back and a moment later the visit's answer replaced it with the page the visitor had given up
  on. The visit now ends when the page is left. A refresh, a form's POST and the holes of a streamed page
  go on as before.
- `@ultimat3/render`: a `<script src>` that never answers holds back only the page it is on. After a soft
  visit the next page's own scripts waited behind it, for up to 30 seconds, and then the page was loaded
  again. The scripts of one page still run in their order, each after the one before it.
- `@ultimat3/ui`: a segment of a stacked `BarChart` is at least 2px tall. One failure on top of a thousand
  done was a tenth of a pixel, so nobody saw it. What a thin segment gains is taken from the tall ones of
  the same stack, whose end stays where the sum puts it. A stack with no segment under 2px is drawn as it was.
- `@ultimat3/ui`: a `NavList` in an island keeps its links when `currentHref` changes: the mark moves, and the
  link just pressed keeps its focus, a group the reader opened stays open. It was drawn anew each time.
  A `BottomNav` in an island now follows `currentHref` at all; it kept the mark it was first drawn with.
- `@ultimat3/ui`: in a `Tree` and a `Menu`, an arrow, Home or End ends the word being typed, and in a `Tree` a
  press or a click does too. Space within half a second of a typed letter was taken for a letter of that word, so it did not
  press the item moved to.
