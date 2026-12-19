# hook-units

Declare a coding-agent hook once and deliver it to the hosts that can express
it. `hook-units` validates a provider manifest, translates it through data-only
host profiles, reconciles shared hook carriers without overwriting foreign
entries, and exposes one runtime contract to provider scripts.

The runtime has no production dependencies and requires Node.js 22 or newer.

## Install and run

The package is currently distributed as source or a locally built tarball.
There is no published registry package yet. From the package root:

```sh
npm ci
node bin/cli.js check path/to/hook-units.json --host claude-code
node bin/cli.js plan path/to/hook-units.json --host claude-code
```

The executable is also exposed as `hook-units` when the package is installed
locally.

For a safe first smoke, keep all state and carriers under a temporary directory.
The write guard is then satisfied without touching an installed agent's real
configuration:

```sh
export HOOK_UNITS_HOME="$(mktemp -d)/state"
export HOOK_UNITS_USER_HOME="$(mktemp -d)/user"
node bin/cli.js check test/fixtures/cli/hook-units.json --host claude-code --json
node bin/cli.js plan test/fixtures/cli/hook-units.json --host claude-code --scope user --json
node bin/cli.js apply test/fixtures/cli/hook-units.json --host claude-code --scope user --dry-run --json
```

On PowerShell, set the two variables with `$env:HOOK_UNITS_HOME` and
`$env:HOOK_UNITS_USER_HOME` before running the same commands. A real carrier
write always requires the explicit `--allow-real-carriers` flag.

## Commands

```text
node bin/cli.js check <manifest...> [--host <id>...]
node bin/cli.js plan <manifest...> [--host <id>...] [--scope user|project]
node bin/cli.js apply <manifest...> [--host <id>...] [--dry-run]
node bin/cli.js remove <manifest...> [--host <id>...]
node bin/cli.js converge [--host <id>...] [--scope user|project]
node bin/cli.js list [--host <id>...]
node bin/cli.js exec --host <id> --unit <id>
node bin/cli.js profile <id>
```

Write commands protect carriers with a temporary-directory safety guard unless
the caller explicitly opts into a real carrier. A write round validates every
unit before changing anything, holds one home-level lock, and preserves entries
that do not belong to `hook-units`.

## Provider manifest

A provider keeps one `hook-units.json` file. Provider code receives the common
runtime contract and does not need to know which host launched it.

```json
{
  "formatVersion": 1,
  "provider": "example-provider",
  "units": [
    {
      "id": "example-provider/check-description",
      "event": "PostToolUse",
      "match": { "tools": ["Edit", "Write"] },
      "run": ["{node}", "scripts/check-description.mjs"],
      "timeoutMs": 5000
    }
  ]
}
```

The installed carrier entry is always an invocation of the form
`node <entry> exec --host <host> --unit <id>`. See [`docs/spec/`](docs/spec/)
for the manifest, runtime, compatibility, host-profile, CLI, and reconciliation
contracts. Consumers should start with [`docs/spec/compatibility.md`](docs/spec/compatibility.md)
when they need to read reports or runtime envelopes.

## SDK boundary

Source consumers can import the stable SDK boundary from `lib/sdk.js`.

```js
import { createRuntimeContext } from "./lib/sdk.js";

const context = createRuntimeContext({
  home: { path: "/tmp/hook-units" },
  filesystem: { mode: "read-only" },
  clock: { source: "test" }
});
```

The v1 RuntimeContext is an opt-in serializable descriptor for `home`,
`profiles`, `registry`, `filesystem`, `lock`, and `clock`. Provider and unit
SHA-256 summaries are available through the same boundary. Both are additive
metadata and do not change existing CLI or runtime decisions.

## Host profiles

Host differences live in [`profiles/`](profiles/). The core implementation does
not branch on host names. A new host is represented by a profile and its tests.
The profiles currently shipped here cover Claude Code, Codex, ZCode, GitHub
Copilot, Gemini CLI, and Antigravity in draft status.

## Development

```sh
npm ci
npm test
npm run scan:public
```

## Release gate

Run the strict scan before creating a public projection:

```sh
node scripts/check-public-surface.mjs --release
```

The strict scan rejects an unset license and any file or content that belongs
to the development repository.

Tests use temporary homes for carriers, registries, and receipts. They do not
write to an installed agent's real configuration.

## Status and license

This source publication surface uses the MIT License. See [`LICENSE`](LICENSE)
for the complete grant and terms.

