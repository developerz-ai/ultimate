### Fixed

- **A form field in an island keeps what was typed when something beside it changes.** An error that appeared or went
  drew a `Field`'s control again, empty and without the focus: the README's own `useForm` form lost every field on a
  refused submit. `Field` now hands its control one live object. And a `value` or `checked` is written when IT changes,
  no longer whenever `aria-invalid`, `disabled` or a label beside it does: `Input`, `Textarea`, `Checkbox`, `Switch`,
  `Radio`, `Select`, `Slider`, `DatePicker`, `DateRangePicker`, `TimeRangePicker`, and the boxes of a selectable
  `DataTable` or `Board`. A new option label or a disabled option no longer takes the pick of a `Select` or `Radio`, and
  a half-typed date keeps its parts.
- **A form reset gives an island's fields the value they were first drawn with.** It emptied them: the value was only
  ever a property. A `Slider`'s number and a date picker's calendar follow the reset, inside the bounds of that moment.
- **A form reset that the page cancels takes nothing away, and a value the page gives right after a reset stands.** `Combobox` and `SearchableSelect` went back to their first
  value all the same, on "Discard your changes?" answered with no; `SearchableSelect` told its `onChange` so. The value
  given may be the one just picked, as after a save: `Select`, `Radio`, `Combobox` and `SearchableSelect` show it.
- **A `SearchableSelect` sends its first value as soon as its form is reset**, as a native select does:
  `form.reset(); new FormData(form)` in one handler sent the pick from before the reset. A required one left empty by the
  reset refuses `form.requestSubmit()` in the same handler.
- **A form reset gives a box of a `DataTable` or `Board` with `selection.onChange` what is selected now.** It gave back
  the tick the box was drawn with, and `onChange` heard nothing: a row that had been cleared was sent. And an "all
  matching" ticked for one filter is not what a reset gives back under another.
- **A `DatePicker` or `DateRangePicker` whose `value`, `from` or `to` changes to something that is no date** says
  `X_UI_INVALID_VALUE` on the console and keeps its field, where it emptied it.
- **The calendar of a `DatePicker` or a `DateRangePicker` shows a `value`, `from` or `to` that was changed from outside**,
  and a `Calendar` given another `value` shows its month.
- **A key no longer drops the focus to the page.** Arrow keys and PageUp/PageDown into another month of a `Calendar`
  went on nowhere; so did sorting a `DataTable`, paging it or a `Pagination`, and taking a chip, or all of them, off
  a `SearchableSelect`. When the pressed control goes or is disabled, on the first or last page, the next usable one takes
  the focus. One that a `<fieldset disabled>` disables, or that is hidden or `inert`, is passed over, and a focus your own update moved
  stays where you put it. The links of a `Pagination` with `hrefFor` stay the same ones from page to page.
- **A `DataTable` with `selection.onChange` goes on after an error.** Its tick-all box, drawn again with the table, stopped
  every update of the island in `x dev`. And an `onChange` that comes or goes while the table is mounted is followed: by the
  row boxes, the tick-all box and the bar, and by the boxes of a `Board`.

### Changed

- `@ultimat3/ui`: an app that relied on a neighbouring attribute to put a refused edit back writes it back in the handler:
  `event.currentTarget.checked = before`.
- `@ultimat3/ui`: a mounted `SearchableSelect` sends its picks through an unseen native `<select multiple>`, no longer
  through hidden inputs. A test that read `input[type="hidden"][name="tz"]` reads `select[name="tz"]`. So a `disabled`
  one sends nothing, as it did with scripting off, and a required one is refused in the browser's own words. Several
  picks are sent in the list's order, as with scripting off, and with `onSearch` the first values before the later ones.
- `@ultimat3/ui`: a `SearchableSelect` of one choice with no `value` sends nothing until something is picked, with scripting off and
  before the island mounts too: a disabled first option says `placeholder`, or `ui.select.none`. It sent its first option
  there, and `required` let that pass.
