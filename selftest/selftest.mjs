// hook-units self-test provider: the smallest example of the general runtime
// contract (docs/spec/runtime-contract.md). It reads the envelope from stdin,
// appends one line to selftest.log in the hook-units home, and prints nothing,
// so the host gets no conclusion from it.
import { appendFileSync, mkdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

async function readStdin(stream) {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

const userHome = process.env.HOOK_UNITS_USER_HOME || os.homedir()
const home = process.env.HOOK_UNITS_HOME || path.join(userHome, '.hook-units')

let input = {}
try {
  input = JSON.parse((await readStdin(process.stdin)) || '{}')
} catch {
  // Not JSON: the firing is still recorded, without the event fields.
}

const line = {
  at: new Date().toISOString(),
  host: process.env.HOOK_UNITS_HOST,
  unit: process.env.HOOK_UNITS_UNIT_ID,
  event: input.hook_event_name,
  source: input.source,
  session: input.session_id,
  cwd: input.cwd,
}

mkdirSync(home, { recursive: true })
appendFileSync(path.join(home, 'selftest.log'), `${JSON.stringify(line)}\n`)
