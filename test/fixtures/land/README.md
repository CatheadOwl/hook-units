---
description: "Landing engine test fixtures — controlled manifests for test/land.test.js that use only built-in placeholders"
---

# land fixtures — controlled manifests for the landing engine tests

Own manifests for test/land.test.js: they use only built-in placeholders
(`{node}`, `{provider}`, `{home}`) so landing does not depend on user config
anchors, and they exercise multi-host declarations, overrides, a host-mapping
error (an event one target host lacks), project scope and anchor expansion.

- `basic/hook-units.json` (provider land-a): two-host unit with a codex
  override, a zcode-only unit, and a unit whose event codex does not support.
- `other/hook-units.json` (provider land-b): two zcode-only units, for
  two-manifests-on-one-carrier cases.
- `project-scope/hook-units.json` (provider land-c): one project-scope unit and
  one user-scope unit, for scope selection and the scope-skipped verdict.
- `anchors/hook-units.json` (provider land-d): a unit whose run uses a user
  anchor `{au}`, for the resolveUnit anchor expansion test (seeded into the
  registry directly; it is not landable without anchors).
- `flat/hook-units.json` (provider land-e): units for the flat-layout host in
  the profiles (dedicated carrier with a version envelope).
