### Added

- `@ultimat3/entity`: `eq`, `neq` and `in` on a `json()` column take the value itself, `andWhere('settings', 'eq', { theme: 'dark' })`, and mean the same on both drivers: keys in any order, numbers by amount, a list in its own order. On Postgres an object was `X_SQL_UNSAFE` and a string, a number or a list `X_DB_STATEMENT_FAILED`, while the memory driver answered, so the unit test passed and the page failed. `JSON.stringify(value)`, the one operand Postgres answered, still finds what it found and is logged once per column (`entity.json.text_operand`); from the next major a string is only a string. A value no `jsonb` holds (a bigint, a cycle, a NUL) is `X_INVARIANT_VIOLATED` on both.
- `@ultimat3/entity`: `andWhere` takes the parts of a money column, `'price.currency'` and `'price.minor'`. Both drivers answered them and the type refused them, so an app needed a cast.

### Fixed

- `@ultimat3/entity`: a seed's `upsert` whose `by` holds a `null` (the plan for every region, a global setting) updates the stored row. It inserted one more on every run once a value had changed, and reported `updated`. Look for rows it left behind, with the columns of your `by`: `select region, code, count(*), array_agg(id order by id) from plans group by region, code having count(*) > 1`. The seed now keeps the row with the lowest id up to date; move what points at the others, then delete them.
- `@ultimat3/i18n`: an app in `pt` or `pt-PT` shows the framework's strings in Portuguese, where every one was `⟦ui.dismiss⟧`. A locale stands on the shipped catalog of its language and script, whatever the region, and your own catalog still wins. The shipped wording is Brazil's.
- `@ultimat3/jobs`: a csv export writes an exact negative number as a number. `decimal()`, `bigint()` and `toDecimalString()` answer text, so a refund of `-12.50` was exported as `'-12.50`, which the import refuses. Only a cell that is `-`, digits and at most one fraction is let through; `-1+1` and `-1e5` are still neutralised.
- `@ultimat3/mail`: an inbound message whose `Date:` names no zone is read as UTC on every server, as RFC 5322 says. It was read in the server's own zone. Nothing changes on a server in UTC.
- `@ultimat3/entity`: the fix for `X_AGGREGATE_MIXED_CURRENCY` names the currencies to ask for, one call each, and the call compiles as printed. It named `countBy('price.currency')`, which is always refused.
- `@ultimat3/entity`: `countBy` on a `bigint()` column orders equal counts by number: 9 before 10.
- `@ultimat3/entity`: the memory driver looks an `in` list up instead of walking it for each row. 4,000 ids against 2,000 rows took 7.3 s of CPU and take 0.05 s.
