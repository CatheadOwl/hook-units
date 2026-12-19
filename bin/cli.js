#!/usr/bin/env node
// hook-units CLI entry. Dispatch lives in lib/commands.js.
import { run } from '../lib/commands.js'

const code = await run(process.argv.slice(2), {
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
})
process.exitCode = code
