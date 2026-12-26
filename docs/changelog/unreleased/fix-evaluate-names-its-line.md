### Changed

- `@ultimat3/testing`: a `page.evaluate()` that throws in the browser says what the page threw,
  `Cannot read properties of null (reading 'textContent')`, and its stack starts at the line of the
  test that asked. It said `"Uncaught"`, at a line inside the driver. `waitFor`
  says so in the same words when its last poll threw.
