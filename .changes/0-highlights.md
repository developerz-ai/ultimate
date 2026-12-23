### Highlights

- Pages keep what a visitor did. Text typed before an island loads stays, one failing island no longer stops the others, and with client navigation a double click submits a form once.
- `x routes` prints the permission each page asks for, and `x verify` says when a page stops asking for one.
- An AI agent on your admin no longer sees a column you marked `sensitive` or `hidden`. An action that answers with part of another table's row names it in `output`.
- A job that declares how to undo its steps (`compensates: true`) is undone however it ends: a timeout, a cancel or a crash included.
- `x g resource invoice number:text amount:money due:date:nullable` writes the entity, form, table and tests for those columns.
