// The self-test provider and the probes (selftest/) through the real executable,
// in a temporary home. They are the instruments of the real-host experiments, so
// they are proven here before anything touches a real carrier.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const cli = path.join(root, 'bin', 'cli.js')
const selftest = path.join(root, 'selftest')
const SELFTEST = path.join(selftest, 'hook-units.json')
const PROBES = path.join(selftest, 'probes', 'hook-units.json')
const HOST = 'claude-code'

function tempHomes(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hook-units-selftest-'))
  assert.ok(dir.startsWith(os.tmpdir()), 'the temporary home must lie under the temp directory')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return { home: path.join(dir, 'user'), units: path.join(dir, 'units') }
}

function hookUnits(args, homes, input) {
  assert.ok(homes.units.startsWith(os.tmpdir()) && homes.home.startsWith(os.tmpdir()), 'both overrides must lie under the temp directory')
  const env = { ...process.env, HOOK_UNITS_HOME: homes.units, HOOK_UNITS_USER_HOME: homes.home }
  return spawnSync(process.execPath, [cli, ...args], { input, env, encoding: 'utf8', cwd: selftest })
}

function readLog(homes, name) {
  const file = path.join(homes.units, name)
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

function carrierFile(homes, host = HOST) {
  const profile = JSON.parse(readFileSync(path.join(root, 'profiles', `${host}.json`), 'utf8'))
  return path.normalize(profile.config.carriers.user.path.replace('{home}', homes.home))
}

function ownIds(doc) {
  const out = new Set()
  const walk = (node) => {
    if (Array.isArray(node)) {
      if (node.includes('--unit') && typeof node[node.indexOf('--unit') + 1] === 'string') out.add(node[node.indexOf('--unit') + 1])
      node.forEach(walk)
    } else if (node !== null && typeof node === 'object') {
      Object.values(node).forEach(walk)
    } else if (typeof node === 'string') {
      // Shell-form hosts carry the invocation inside one command string.
      for (const m of node.matchAll(/--unit\s+"?([^"\s]+)/g)) out.add(m[1])
    }
  }
  walk(doc)
  return [...out].sort()
}

const payload = (event, extra = {}) => JSON.stringify({ hook_event_name: event, session_id: 's-1', cwd: selftest, ...extra })
const exec = (unit, homes, input, host = HOST) => hookUnits(['exec', '--host', host, '--unit', unit], homes, input)

test('both manifests validate with zero error verdicts on claude-code, zcode and codex', (t) => {
  const homes = tempHomes(t)
  for (const host of [HOST, 'zcode', 'codex']) {
    for (const file of [SELFTEST, PROBES]) {
      const r = hookUnits(['check', file, '--host', host, '--json'], homes)
      assert.equal(r.status, 0, r.stderr)
      assert.equal(JSON.parse(r.stdout).verdicts.filter((v) => v.level === 'error').length, 0, `${path.basename(path.dirname(file))} on ${host}`)
    }
  }
})

test('landing on claude-code takes the five probes allowed there; removing the probes leaves the self-test', (t) => {
  const homes = tempHomes(t)
  const landed = hookUnits(['apply', SELFTEST, PROBES, '--host', HOST, '--json'], homes)
  assert.equal(landed.status, 0, landed.stderr)
  assert.deepEqual(
    ownIds(JSON.parse(readFileSync(carrierFile(homes), 'utf8'))),
    ['hook-units-probe/context', 'hook-units-probe/context-shell', 'hook-units-probe/deny', 'hook-units-probe/log-post', 'hook-units-probe/log-pre', 'hook-units/selftest'],
  )
  const codes = JSON.parse(landed.stdout).verdicts.map((v) => `${v.unit}:${v.code}`)
  assert.ok(codes.includes('hook-units-probe/exit2:host-not-allowed'), codes.join(', '))
  assert.ok(codes.includes('hook-units-probe/oversize:host-not-allowed'), codes.join(', '))

  const removed = hookUnits(['remove', PROBES, '--host', HOST, '--json'], homes)
  assert.equal(removed.status, 0, removed.stderr)
  assert.deepEqual(ownIds(JSON.parse(readFileSync(carrierFile(homes), 'utf8'))), ['hook-units/selftest'])
})

test('the self-test appends one line per firing through the real entry and prints nothing', (t) => {
  const homes = tempHomes(t)
  assert.equal(hookUnits(['apply', SELFTEST, '--host', HOST, '--json'], homes).status, 0)
  for (let i = 0; i < 2; i++) {
    const r = exec('hook-units/selftest', homes, payload('SessionStart', { source: 'startup' }))
    assert.equal(r.status, 0, r.stderr)
    assert.equal(r.stdout, '')
  }
  const lines = readLog(homes, 'selftest.log')
  assert.equal(lines.length, 2)
  assert.equal(lines[0].event, 'SessionStart')
  assert.equal(lines[0].source, 'startup')
  assert.equal(lines[0].unit, 'hook-units/selftest')
  assert.equal(lines[0].host, HOST)
  assert.equal(lines[0].session, 's-1')
  assert.match(lines[0].at, /^\d{4}-\d{2}-\d{2}T/)
})

test('the deny probe denies a marked shell command and stays silent otherwise', (t) => {
  const homes = tempHomes(t)
  assert.equal(hookUnits(['apply', PROBES, '--host', HOST, '--json'], homes).status, 0)
  const pre = (command) => payload('PreToolUse', { tool_name: 'Bash', tool_input: { command } })

  const denied = exec('hook-units-probe/deny', homes, pre('echo hook-units-probe-deny'))
  assert.equal(denied.status, 0, denied.stderr)
  assert.equal(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision, 'deny')

  const untouched = exec('hook-units-probe/deny', homes, pre('echo hello'))
  assert.equal(untouched.status, 0)
  assert.equal(untouched.stdout, '')
})

test('the context probe injects after the marker file and stays silent otherwise', (t) => {
  const homes = tempHomes(t)
  assert.equal(hookUnits(['apply', PROBES, '--host', HOST, '--json'], homes).status, 0)
  const post = (file) => payload('PostToolUse', { tool_name: 'Read', tool_input: { file_path: file } })

  const injected = exec('hook-units-probe/context', homes, post('D:/work/hook-units-probe-context.txt'))
  assert.equal(injected.status, 0, injected.stderr)
  assert.match(JSON.parse(injected.stdout).hookSpecificOutput.additionalContext, /HU-PROBE-7F3A/)

  const untouched = exec('hook-units-probe/context', homes, post('D:/work/other.txt'))
  assert.equal(untouched.stdout, '')
})

test('the shell context probe injects after a shell command that names the marker file and stays silent otherwise', (t) => {
  const homes = tempHomes(t)
  const post = (command) => payload('PostToolUse', { tool_name: 'Bash', tool_input: { command } })
  for (const host of [HOST, 'zcode', 'codex']) {
    assert.equal(hookUnits(['apply', PROBES, '--host', host, '--json'], homes).status, 0)

    const injected = exec('hook-units-probe/context-shell', homes, post('cat hook-units-probe-context.txt'), host)
    assert.equal(injected.status, 0, `${host}: ${injected.stderr}`)
    assert.match(JSON.parse(injected.stdout).hookSpecificOutput.additionalContext, /HU-PROBE-7F3A/)

    const untouched = exec('hook-units-probe/context-shell', homes, post('echo hello'), host)
    assert.equal(untouched.status, 0)
    assert.equal(untouched.stdout, '')
  }
})

test('landing on codex takes seven probes; the structured deny, the exit-2 block, the JSON block and the shell context injection translate', (t) => {
  const homes = tempHomes(t)
  const landed = hookUnits(['apply', PROBES, '--host', 'codex', '--json'], homes)
  assert.equal(landed.status, 0, landed.stderr)
  assert.deepEqual(ownIds(JSON.parse(readFileSync(carrierFile(homes, 'codex'), 'utf8'))), [
    'hook-units-probe/context-shell',
    'hook-units-probe/deny',
    'hook-units-probe/exit2',
    'hook-units-probe/json-block',
    'hook-units-probe/log-post',
    'hook-units-probe/log-pre',
    'hook-units-probe/oversize',
  ])
  const codes = JSON.parse(landed.stdout).verdicts.map((v) => `${v.unit}:${v.code}`)
  assert.ok(codes.includes('hook-units-probe/context:host-not-allowed'), codes.join(', '))

  const pre = (command) => payload('PreToolUse', { tool_name: 'Bash', tool_input: { command } })
  const denied = exec('hook-units-probe/deny', homes, pre('echo hook-units-probe-deny'), 'codex')
  assert.equal(denied.status, 0, denied.stderr)
  assert.equal(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision, 'deny')

  // codex lists PreToolUse among the events an exit code 2 blocks, but on
  // win32 that code does not reach the host: its launcher shell (observed
  // pwsh -Command) reports every failure as 1, so there the block travels as
  // JSON. Elsewhere the entry hands exit 2 through with the reason on stderr,
  // as on zcode.
  const blocked = exec('hook-units-probe/exit2', homes, pre('echo hook-units-probe-exit2'), 'codex')
  if (process.platform === 'win32') {
    assert.equal(blocked.status, 0, blocked.stderr)
    assert.deepEqual(JSON.parse(blocked.stdout), {
      decision: 'block',
      reason: 'hook-units probe: blocked by hook-units-probe/exit2',
    })
    assert.match(blocked.stderr, /exit code 2 does not reach this host on win32/)
  } else {
    assert.equal(blocked.status, 2, blocked.stderr)
    assert.match(blocked.stderr, /blocked by hook-units-probe\/exit2/)
  }
  const passed = exec('hook-units-probe/exit2', homes, pre('echo hello'), 'codex')
  assert.equal(passed.status, 0)
  assert.equal(passed.stdout, '')

  // The provider's own JSON block passes through unchanged in shape, on
  // every platform.
  const jsonBlock = exec('hook-units-probe/json-block', homes, pre('echo hook-units-probe-json-block'), 'codex')
  assert.equal(jsonBlock.status, 0, jsonBlock.stderr)
  assert.deepEqual(JSON.parse(jsonBlock.stdout), {
    decision: 'block',
    reason: 'hook-units probe: blocked by hook-units-probe/json-block',
  })

  // What codex does with output over its limit is not known yet (the probe
  // exists to find out on the real host); here only the entry's side is
  // pinned: it passes the provider's context through.
  const big = exec('hook-units-probe/oversize', homes, payload('UserPromptSubmit', { prompt: 'go hook-units-probe-oversize' }), 'codex')
  assert.equal(big.status, 0, big.stderr)
  assert.ok(big.stdout.length > 32768, `expected more than 32768 bytes, got ${big.stdout.length}`)
})

test('the exit-2 and oversize probes on zcode: exit 2 blocks, oversize exceeds the 32768-byte host cap', (t) => {
  const homes = tempHomes(t)
  assert.equal(hookUnits(['apply', PROBES, '--host', 'zcode', '--json'], homes).status, 0)
  const pre = (command) => payload('PreToolUse', { tool_name: 'Bash', tool_input: { command } })

  // The entry hands exit 2 through: exit code 2 with the reason on stderr,
  // which the zcode profile lists as a blocking form for PreToolUse.
  const blocked = exec('hook-units-probe/exit2', homes, pre('echo hook-units-probe-exit2'), 'zcode')
  assert.equal(blocked.status, 2, blocked.stderr)
  assert.match(blocked.stderr, /blocked by hook-units-probe\/exit2/)
  assert.equal(blocked.stdout, '')
  const passed = exec('hook-units-probe/exit2', homes, pre('echo hello'), 'zcode')
  assert.equal(passed.status, 0)
  assert.equal(passed.stdout, '')

  const big = exec('hook-units-probe/oversize', homes, payload('UserPromptSubmit', { prompt: 'go hook-units-probe-oversize' }), 'zcode')
  assert.equal(big.status, 0, big.stderr)
  assert.ok(big.stdout.length > 32768, `expected more than 32768 bytes, got ${big.stdout.length}`)
  const small = exec('hook-units-probe/oversize', homes, payload('UserPromptSubmit', { prompt: 'go' }), 'zcode')
  assert.equal(small.stdout, '')
})

test('the probe log records shapes, never a tool input value', (t) => {
  const homes = tempHomes(t)
  assert.equal(hookUnits(['apply', PROBES, '--host', HOST, '--json'], homes).status, 0)
  const r = exec('hook-units-probe/log-pre', homes, payload('PreToolUse', {
    tool_name: 'Bash',
    tool_input: { command: 'echo SECRET-VALUE-123' },
    tool_profile: { name: 'shell', input: { command: 'echo SECRET-VALUE-123' } },
  }))
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout, '')

  const raw = readFileSync(path.join(homes.units, 'selftest-probe.log'), 'utf8')
  assert.equal(raw.includes('SECRET-VALUE-123'), false, 'no tool input value reaches the log')
  const [line] = readLog(homes, 'selftest-probe.log')
  assert.equal(line.unit, 'hook-units-probe/log-pre')
  assert.equal(line.event, 'PreToolUse')
  assert.equal(line.tool_name, 'Bash')
  assert.deepEqual(line.tool_input_keys, ['command'])
  assert.deepEqual(line.tool_profile, { name: 'shell', input_keys: ['command'] })
  assert.ok(Array.isArray(line.keys))

  // A file profile keeps the operation kinds and drops the paths.
  const edit = exec('hook-units-probe/log-pre', homes, payload('PreToolUse', {
    tool_name: 'Edit',
    tool_input: { file_path: 'D:/work/SECRET-VALUE-123.md', old_string: 'a', new_string: 'b' },
    tool_profile: { name: 'file.modify', input: { operations: [{ kind: 'edit', path: 'D:/work/SECRET-VALUE-123.md' }] } },
  }))
  assert.equal(edit.status, 0, edit.stderr)
  const lines = readLog(homes, 'selftest-probe.log')
  assert.deepEqual(lines[1].tool_profile, { name: 'file.modify', input_keys: ['operations'], operations: ['edit'] })
  assert.equal(readFileSync(path.join(homes.units, 'selftest-probe.log'), 'utf8').includes('SECRET-VALUE-123'), false)
})
