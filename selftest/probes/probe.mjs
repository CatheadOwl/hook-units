// hook-units probe provider: one script behind several units, told apart by
// HOOK_UNITS_UNIT_ID. Every firing first records the SHAPE of the envelope it
// received in selftest-probe.log in the hook-units home: key names, tool names
// and the tool profile, never a tool input value. Then the unit acts:
//   log-pre, log-post   record only
//   deny                PreToolUse: deny a shell command carrying "hook-units-probe-deny"
//   context             PostToolUse: inject context after reading hook-units-probe-context.txt
//   context-shell       PostToolUse: the same injection after a shell command that names that
//                       file (hosts whose model reads files through the shell)
//   exit2               PreToolUse: exit 2 with a reason for "hook-units-probe-exit2"
//   json-block          PreToolUse: a JSON decision "block" for
//                       "hook-units-probe-json-block" (hosts whose launcher
//                       shell hides the exit code)
//   oversize            UserPromptSubmit: about 40 KB of context when the prompt carries
//                       "hook-units-probe-oversize"
import { appendFileSync, mkdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const DENY_MARKER = 'hook-units-probe-deny'
const EXIT2_MARKER = 'hook-units-probe-exit2'
const JSON_BLOCK_MARKER = 'hook-units-probe-json-block'
const OVERSIZE_MARKER = 'hook-units-probe-oversize'
const CONTEXT_FILE = 'hook-units-probe-context.txt'
const CONTEXT_MARKER = 'HU-PROBE-7F3A'
const OVERSIZE_BYTES = 40000

async function readStdin(stream) {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

// What the host sent, without any tool input value: a command line or a file
// body can carry anything, so only key names go into the log. The tool profile
// is reduced the same way: its shell input repeats the command.
function shapeOf(input) {
  const record = {
    at: new Date().toISOString(),
    unit: process.env.HOOK_UNITS_UNIT_ID,
    event: input.hook_event_name,
    keys: Object.keys(input).sort(),
  }
  if (typeof input.tool_name === 'string') record.tool_name = input.tool_name
  if (isObject(input.tool_input)) record.tool_input_keys = Object.keys(input.tool_input).sort()
  if (isObject(input.tool_profile)) {
    const profileInput = isObject(input.tool_profile.input) ? input.tool_profile.input : {}
    record.tool_profile = {
      name: input.tool_profile.name,
      input_keys: Object.keys(profileInput).sort(),
      operations: Array.isArray(profileInput.operations) ? profileInput.operations.map((op) => (isObject(op) ? op.kind : typeof op)) : undefined,
    }
  }
  if (isObject(input.host)) {
    record.host = {
      id: input.host.id,
      event: input.host.event,
      tool_name: input.host.tool_name,
      keys: Object.keys(input.host).sort(),
    }
  }
  return record
}

const userHome = process.env.HOOK_UNITS_USER_HOME || os.homedir()
const home = process.env.HOOK_UNITS_HOME || path.join(userHome, '.hook-units')

let input = {}
try {
  input = JSON.parse((await readStdin(process.stdin)) || '{}')
} catch {
  // Not JSON: recorded as an empty shape.
}

mkdirSync(home, { recursive: true })
appendFileSync(path.join(home, 'selftest-probe.log'), `${JSON.stringify(shapeOf(input))}\n`)

const name = (process.env.HOOK_UNITS_UNIT_ID ?? '').split('/')[1]
const toolInput = isObject(input.tool_input) ? input.tool_input : {}
const command = typeof toolInput.command === 'string' ? toolInput.command : ''
const output = (value) => process.stdout.write(`${JSON.stringify(value)}\n`)
const injectContext = () =>
  output({
    hookSpecificOutput: {
      hookEventName: 'PostToolUse',
      additionalContext: `hook-units probe context marker: ${CONTEXT_MARKER}`,
    },
  })

if (name === 'deny' && command.includes(DENY_MARKER)) {
  output({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: 'hook-units probe: denied by hook-units-probe/deny',
    },
  })
} else if (name === 'context' && path.basename(String(toolInput.file_path ?? '')) === CONTEXT_FILE) {
  injectContext()
} else if (name === 'context-shell' && command.includes(CONTEXT_FILE)) {
  injectContext()
} else if (name === 'exit2' && command.includes(EXIT2_MARKER)) {
  process.stderr.write('hook-units probe: blocked by hook-units-probe/exit2\n')
  process.exit(2)
} else if (name === 'json-block' && command.includes(JSON_BLOCK_MARKER)) {
  output({ decision: 'block', reason: 'hook-units probe: blocked by hook-units-probe/json-block' })
} else if (name === 'oversize' && typeof input.prompt === 'string' && input.prompt.includes(OVERSIZE_MARKER)) {
  output({
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: `${OVERSIZE_MARKER} ${'x'.repeat(OVERSIZE_BYTES)}`,
    },
  })
}
