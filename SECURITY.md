# Security policy

Please do not publish credentials, private configuration files, or carrier
snapshots in an issue or pull request. Report a security problem privately to
the project owner before opening a public issue.

The runtime is designed to avoid modifying foreign carrier entries and to fail
closed when a managed unit cannot be resolved. These properties are tested in
the test suite and are not a substitute for reviewing a provider before it is
installed on a real host.

