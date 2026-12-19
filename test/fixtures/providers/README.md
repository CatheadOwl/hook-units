# Provider fixtures

These manifests exercise the public unit format and validation paths. They use
placeholder commands and fixture identifiers. They are synthetic test inputs
and do not describe an installed host or a user's filesystem.

The fixtures cover general units, host restrictions, native protocol units,
tool matchers, lifecycle events, failure policies, and per-host overrides.
They are loaded by `test/schema.test.js` and must remain valid against both the
published JSON schema and the production validator.
