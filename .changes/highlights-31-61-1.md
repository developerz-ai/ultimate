### Highlights

- **Validators are per request:** a declared read's ETag now hashes the request target as well as the actor and the body, so a validator for one input never revalidates another.
- **Fixes:** prompt fence names escaped completely, service worker build ids escaped, and `step.waitForEvent` on an in-memory bus outside development refused instead of parking for 24 hours.
