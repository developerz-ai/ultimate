### Added

- `smtpMailDriver({ ca })` trusts a private root for SMTP TLS, on STARTTLS and `smtps://` alike, with verification still on.
- A Mailpit service in the test stack (`TEST_SMTP_URL`, `needs: ['smtp']`). The mail driver conformance suite runs live against it over STARTTLS and AUTH (#1778).
- A test that fails unless the APNs transport actually negotiates HTTP/2 with a real TLS server (#1779).
