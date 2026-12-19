---
description: "Generated Codex command-hook output schemas copied from openai/codex at a pinned commit, used to validate the Codex dialect translations"
---

# codex-schema fixtures

Generated command-hook output schemas copied from the openai/codex repository,
`codex-rs/hooks/schema/generated/<event>.command.output.schema.json`, fetched
once via `gh api repos/openai/codex/contents/...` on 2026-12-14 from `main`
commit `982d987bbb76b2a5a66a4c9574657c63c1b9649d` (committed 2026-12-14T15:16:48Z;
the hooks subsystem was last touched around `a03d1f5990f0`, 2026-12-11).

Files are verbatim copies of the upstream generated schemas. They are used by
`test/runtime-*.test.js` to validate the outputs the runtime shim produces for
the nested-strict dialect, via a small hand-written check of `properties` and
`additionalProperties: false` (no Ajv at test-runtime time).

Events covered: `pre-tool-use`, `post-tool-use`, `session-start`, `stop`,
`permission-request`.
