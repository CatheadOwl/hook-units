# Self-test fixtures

This directory contains the smallest provider example and a set of synthetic
probes for checking the common runtime contract. The probes record payload
shape only. They do not record tool argument values.

| Manifest | Purpose |
| --- | --- |
| `hook-units.json` | A minimal `SessionStart` unit that appends one line to the hook-units home. |
| `probes/hook-units.json` | Probe units that exercise logging, blocking, context injection, exit code 2, and output limits. |

Each probe is selected by `HOOK_UNITS_UNIT_ID`. Marker strings are intentionally
synthetic and are documented in `probes/probe.mjs`.

## Running the example

Run the commands below from the publication-surface root with a temporary home
when inspecting the output:

```sh
HOOK_UNITS_HOME=/tmp/hook-units-selftest node bin/cli.js check selftest/hook-units.json --host claude-code
HOOK_UNITS_HOME=/tmp/hook-units-selftest node bin/cli.js apply selftest/hook-units.json --host claude-code --dry-run
```

The probes are test instruments. Remove any installed probe units after an
experiment and review a host's trust requirements before enabling them.
