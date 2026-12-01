### Fixed

- The live TLS replication test reads the CA of the running `postgres-tls` container's own compose project, so `TEST_TLS_ROOT_CERT=docker/.tls/ca.crt` names the same file from every worktree. Read relative to a worktree's own checkout it named a CA that never signed the shared server's certificate, and verification failed (`UNABLE_TO_VERIFY_LEAF_SIGNATURE`). With no such container (CI starts the stack in its own checkout) the path is read as written.
