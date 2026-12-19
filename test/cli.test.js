// End-to-end through the real executable. Every command runs as a child process with both
// home overrides pointing at a temporary directory, so the registry, the receipts and the
// host carriers of this machine are never touched.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const cli = path.join(root, 'bin', 'cli.js')
const fixtures = path.join(root, 'test', 'fixtures', 'cli')
const manifest = path.join(fixtures, 'hook-units.json')
const HOST = 'zcode'
const UNIT = 'cli-fixture/context'
const oversizeManifest = path.join(fixtures, 'oversize.json')

function tempHomes(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hook-units-cli-'))
  assert.ok(dir.startsWith(os.tmpdir()), 'the temporary home must lie under the temp directory')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return { home: path.join(dir, 'user'), units: path.join(dir, 'units') }
}

function hookUnits(args, homes, input, extraEnv = {}) {
  const env = { ...process.env, HOOK_UNITS_HOME: homes.units, HOOK_UNITS_USER_HOME: homes.home, ...extraEnv }
  return spawnSync(process.execPath, [cli, ...args], { input, env, encoding: 'utf8', cwd: fixtures })
}

function carrierFile(homes) {
  const profile = readJson(path.join(root, 'profiles', `${HOST}.json`))
  return path.normalize(profile.config.carriers.user.path.replace('{home}', homes.home))
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

// The first object (a hook entry) whose command string or argument list encodes
// `--unit <id>`: argv-form hosts carry the two as adjacent array items, shell-form
// hosts as one quoted string.
function entryIdsOf(entry) {
  const ids = []
  for (const value of Object.values(entry)) {
    if (typeof value === 'string') {
      for (const m of value.matchAll(/--unit[ "]([a-z0-9._-]+\/[a-z0-9._-]+)/g)) ids.push(m[1])
    }
    if (Array.isArray(value)) {
      value.forEach((item, i) => {
        if (item === '--unit' && typeof value[i + 1] === 'string') ids.push(value[i + 1])
      })
    }
  }
  return ids
}

function findEntry(node, unitId) {
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findEntry(item, unitId)
      if (hit) return hit
    }
    return null
  }
  if (node === null || typeof node !== 'object') return null
  if (entryIdsOf(node).includes(unitId)) return node
  for (const value of Object.values(node)) {
    const hit = findEntry(value, unitId)
    if (hit) return hit
  }
  return null
}

function ownIds(doc) {
  const walk = (node, out) => {
    if (Array.isArray(node)) node.forEach((item) => walk(item, out))
    else if (node !== null && typeof node === 'object') {
      out.push(...entryIdsOf(node))
      Object.values(node).forEach((value) => walk(value, out))
    }
    return out
  }
  return [...new Set(walk(doc, []))].sort()
}

test('no arguments prints the usage and exits 0', (t) => {
  const r = hookUnits([], tempHomes(t))
  assert.equal(r.status, 0)
  assert.match(r.stdout, /hook-units <command> \[options\]/)
  for (const name of ['check', 'plan', 'apply', 'remove', 'list', 'profile']) assert.match(r.stdout, new RegExp(`\\b${name}\\b`))
  assert.doesNotMatch(r.stdout, /\bexec\b/)
})

test('help prints the full usage of every command', (t) => {
  const r = hookUnits(['help'], tempHomes(t))
  assert.equal(r.status, 0)
  assert.match(r.stdout, /hook-units check <manifest\.\.\./)
  assert.match(r.stdout, /hook-units apply <manifest\.\.\./)
})

test('an unknown command or flag exits 1 with the usage', (t) => {
  const homes = tempHomes(t)
  const unknown = hookUnits(['deploy'], homes)
  assert.equal(unknown.status, 1)
  assert.match(unknown.stderr, /unknown command "deploy"/)
  const flag = hookUnits(['check', manifest, '--force'], homes)
  assert.equal(flag.status, 1)
  assert.match(flag.stderr, /--force/)
})

test('all CLI --json usage errors use the versioned error envelope', (t) => {
  const homes = tempHomes(t)
  const unknown = hookUnits(['deploy', '--json'], homes)
  assert.equal(unknown.status, 1)
  const unknownBody = JSON.parse(unknown.stdout)
  assert.equal(unknownBody.schema, 'hook-units/error-report@1')
  assert.equal(unknownBody.operation, 'cli')
  assert.equal(unknownBody.status, 'error')
  assert.equal(unknownBody.error.code, 'unknown-command')

  const usage = hookUnits(['check', manifest, '--force', '--json'], homes)
  assert.equal(usage.status, 1)
  const usageBody = JSON.parse(usage.stdout)
  assert.equal(usageBody.schema, 'hook-units/error-report@1')
  assert.equal(usageBody.operation, 'check')
  assert.equal(usageBody.error.code, 'usage-error')
  assert.match(usageBody.error.message, /force/)
})

test('profile prints a host profile and rejects an unknown host', (t) => {
  const homes = tempHomes(t)
  const ok = hookUnits(['profile', HOST, '--json'], homes)
  assert.equal(ok.status, 0)
  const profile = JSON.parse(ok.stdout)
  assert.equal(profile.host, HOST)
  assert.ok(profile.config?.carriers?.user, 'the profile names a user carrier')
  const bad = hookUnits(['profile', 'nobody'], homes)
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /nobody/)
})

test('check accepts a conforming manifest and exits 1 on a host mapping error', (t) => {
  const homes = tempHomes(t)
  const ok = hookUnits(['check', manifest, '--host', HOST, '--json'], homes)
  assert.equal(ok.status, 0, ok.stderr)
  const okBody = JSON.parse(ok.stdout)
  assert.ok(Array.isArray(okBody.verdicts))
  assert.equal(okBody.verdicts.filter((v) => v.level === 'error').length, 0)
  const bad = hookUnits(['check', path.join(fixtures, 'unsupported-event.json'), '--host', HOST, '--json'], homes)
  assert.equal(bad.status, 1)
  const codes = JSON.parse(bad.stdout).verdicts.map((v) => v.code)
  assert.ok(codes.includes('event-unsupported'), `expected event-unsupported, got ${codes.join(', ')}`)
})

test('plan writes nothing', (t) => {
  const homes = tempHomes(t)
  const r = hookUnits(['plan', manifest, '--host', HOST, '--json'], homes)
  assert.equal(r.status, 0, r.stderr)
  const body = JSON.parse(r.stdout)
  assert.ok(body.changes.some((c) => c.action === 'add' && c.unit === UNIT))
  assert.equal(existsSync(carrierFile(homes)), false, 'plan must not create the carrier')
  assert.equal(existsSync(path.join(homes.units, 'registry.json')), false, 'plan must not create the registry')
})

test('apply lands the entries, repeats as keep, lists them and removes them', (t) => {
  const homes = tempHomes(t)
  const applied = hookUnits(['apply', manifest, '--host', HOST, '--json'], homes)
  assert.equal(applied.status, 0, applied.stderr)
  const first = JSON.parse(applied.stdout)
  assert.deepEqual(first.changes.filter((c) => c.action !== 'keep').map((c) => c.action).sort(), ['add', 'add'])

  const file = carrierFile(homes)
  const doc = readJson(file)
  assert.deepEqual(ownIds(doc), ['cli-fixture/context', 'cli-fixture/startup'])
  const registry = readJson(path.join(homes.units, 'registry.json'))
  assert.equal(registry.installs.length, 1)
  assert.deepEqual(registry.installs[0].hosts, [HOST])
  assert.equal(registry.installs[0].scope, 'user')
  assert.ok(existsSync(`${file}.hook-units-base`), 'the receipt sits next to the carrier')

  const again = hookUnits(['apply', manifest, '--host', HOST, '--json'], homes)
  assert.equal(again.status, 0, again.stderr)
  assert.deepEqual(JSON.parse(again.stdout).changes.map((c) => c.action), ['keep', 'keep'])

  const listed = hookUnits(['list', '--host', HOST, '--json'], homes)
  assert.equal(listed.status, 0, listed.stderr)
  const rows = JSON.parse(listed.stdout).rows
  assert.equal(rows.length, 2)
  for (const row of rows) {
    assert.equal(row.desired, true)
    assert.equal(row.live, true)
    assert.equal(row.base, true)
    assert.equal(row.state, 'keep')
  }

  const removed = hookUnits(['remove', manifest, '--host', HOST, '--json'], homes)
  assert.equal(removed.status, 0, removed.stderr)
  assert.deepEqual(JSON.parse(removed.stdout).changes.map((c) => c.action).sort(), ['remove', 'remove'])
  assert.deepEqual(ownIds(readJson(file)), [])
  assert.equal(readJson(path.join(homes.units, 'registry.json')).installs.length, 0)
})

test('apply reports an edited live entry as a conflict and keeps the edit', (t) => {
  const homes = tempHomes(t)
  assert.equal(hookUnits(['apply', manifest, '--host', HOST, '--json'], homes).status, 0)
  const file = carrierFile(homes)
  const doc = readJson(file)
  const entry = findEntry(doc, UNIT)
  assert.ok(entry, 'the own entry is in the carrier')
  entry.timeoutMs = 987654
  writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`)

  const r = hookUnits(['apply', manifest, '--host', HOST, '--json'], homes)
  assert.equal(r.status, 2, r.stderr)
  const body = JSON.parse(r.stdout)
  assert.equal(body.conflicts.length, 1)
  assert.equal(body.conflicts[0].kind, 'edited')
  assert.equal(body.conflicts[0].unit, UNIT)
  assert.equal(findEntry(readJson(file), UNIT).timeoutMs, 987654, 'the host edit survives')
})

test('a broken manifest makes the whole run write nothing', (t) => {
  const homes = tempHomes(t)
  assert.equal(hookUnits(['apply', manifest, '--host', HOST, '--json'], homes).status, 0)
  const file = carrierFile(homes)
  const receipt = `${file}.hook-units-base`
  const registry = path.join(homes.units, 'registry.json')
  const before = [file, receipt, registry].map((f) => readFileSync(f))

  const r = hookUnits(['apply', path.join(fixtures, 'broken.json'), '--host', HOST, '--json'], homes)
  assert.equal(r.status, 1)
  const codes = JSON.parse(r.stdout).verdicts.map((v) => v.code)
  assert.ok(codes.includes('schema-invalid'), `expected schema-invalid, got ${codes.join(', ')}`)
  const brokenBody = JSON.parse(r.stdout)
  assert.deepEqual(brokenBody.effectiveTargets, [])
  assert.deepEqual(brokenBody.skippedTargets, [{ host: HOST, scope: 'user', project: null, reason: 'schema-invalid' }])
  assert.deepEqual([file, receipt, registry].map((f) => readFileSync(f)), before, 'carrier, receipt and registry are byte-identical')
})

test('remove works after the manifest file is gone or broken', (t) => {
  const homes = tempHomes(t)
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hook-units-cli-manifest-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const copy = path.join(dir, 'hook-units.json')
  cpSync(manifest, copy)
  assert.equal(hookUnits(['apply', copy, '--host', HOST, '--json'], homes).status, 0)

  // Gone.
  rmSync(copy)
  const afterDelete = hookUnits(['remove', copy, '--host', HOST, '--json'], homes)
  assert.equal(afterDelete.status, 0, afterDelete.stderr)
  assert.deepEqual(JSON.parse(afterDelete.stdout).changes.map((c) => c.action).sort(), ['remove', 'remove'])
  assert.deepEqual(ownIds(readJson(carrierFile(homes))), [])
  assert.equal(readJson(path.join(homes.units, 'registry.json')).installs.length, 0)

  // Broken.
  writeFileSync(copy, '{"formatVersion": 1, "provider": ')
  assert.equal(hookUnits(['apply', copy, '--host', HOST, '--json'], homes).status, 1)
})

test('check reports the strict JSON envelope in --json (cli spec section 4)', (t) => {
  const homes = tempHomes(t)
  const r = hookUnits(['check', manifest, '--host', HOST, '--json'], homes)
  assert.equal(r.status, 0, r.stderr)
  const body = JSON.parse(r.stdout)
  assert.equal(body.schema, 'hook-units/check-report@1')
  assert.equal(body.operation, 'check')
  assert.equal(body.status, 'ok')
  assert.deepEqual(body.requestedTargets, [{ host: HOST, scope: 'user', project: null }])
  assert.deepEqual(body.effectiveTargets, body.requestedTargets)
  assert.deepEqual(body.skippedTargets, [])
  assert.ok(Array.isArray(body.verdicts))
})

test('plan, apply and remove reports carry their schema ids, also when a manifest is unreadable (cli spec section 4)', (t) => {
  const homes = tempHomes(t)
  const planned = hookUnits(['plan', manifest, '--host', HOST, '--json'], homes)
  assert.equal(planned.status, 0, planned.stderr)
  const planBody = JSON.parse(planned.stdout)
  assert.deepEqual(Object.keys(planBody).sort(), [
    'changes', 'conflicts', 'effectiveTargets', 'manifests', 'operation', 'requestedTargets', 'schema', 'skippedTargets', 'status', 'verdicts',
  ])
  assert.equal(planBody.schema, 'hook-units/plan-report@1')
  assert.equal(planBody.status, 'ok')

  const applied = hookUnits(['apply', manifest, '--host', HOST, '--json'], homes)
  assert.equal(applied.status, 0, applied.stderr)
  assert.equal(JSON.parse(applied.stdout).schema, 'hook-units/apply-report@1')

  const removed = hookUnits(['remove', manifest, '--host', HOST, '--json'], homes)
  assert.equal(removed.status, 0, removed.stderr)
  assert.equal(JSON.parse(removed.stdout).schema, 'hook-units/remove-report@1')

  // An unreadable manifest reports in the same shape, under the same id.
  const unreadable = hookUnits(['apply', path.join(fixtures, 'broken.json'), '--host', HOST, '--json'], homes)
  assert.equal(unreadable.status, 1)
  const broken = JSON.parse(unreadable.stdout)
  assert.equal(broken.schema, 'hook-units/apply-report@1', 'an unreadable manifest keeps the report id')
  assert.equal(broken.status, 'ok')
  assert.deepEqual(broken.changes, [])
  const planBroken = hookUnits(['plan', path.join(fixtures, 'broken.json'), '--host', HOST, '--json'], homes)
  assert.equal(planBroken.status, 1)
  assert.equal(JSON.parse(planBroken.stdout).schema, 'hook-units/plan-report@1')
})

test('without --host and without configured hosts, apply targets every host that has a carrier for the scope', (t) => {
  const homes = tempHomes(t)
  const r = hookUnits(['apply', manifest, '--json'], homes)
  assert.equal(r.status, 0, r.stderr)
  const body = JSON.parse(r.stdout)
  const hosts = [...new Set(body.changes.map((c) => c.host))].sort()
  const known = readdirSync(path.join(root, 'profiles')).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).sort()
  assert.deepEqual(hosts, known)
  assert.equal(body.changes.filter((c) => c.action === 'add').length, known.length * 2)
})

test('an apply never retracts another install whose manifest file became unreadable', (t) => {
  const homes = tempHomes(t)
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hook-units-cli-two-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const fileA = path.join(dir, 'a.json')
  const fileB = path.join(dir, 'b.json')
  const other = JSON.parse(readFileSync(path.join(fixtures, 'other.json'), 'utf8'))
  writeFileSync(fileA, readFileSync(manifest))
  writeFileSync(fileB, JSON.stringify(other))
  assert.equal(hookUnits(['apply', fileB, '--host', HOST, '--json'], homes).status, 0)
  assert.equal(hookUnits(['apply', fileA, '--host', HOST, '--json'], homes).status, 0)

  // B's manifest breaks; A is applied again: B's entry must survive.
  writeFileSync(fileB, '{"formatVersion": 1, "provider": ')
  const again = hookUnits(['apply', fileA, '--host', HOST, '--json'], homes)
  assert.equal(again.status, 0, again.stderr)
  const body = JSON.parse(again.stdout)
  assert.equal(body.changes.some((c) => c.unit === 'cli-other/startup'), false, 'the other install must not be touched')
  assert.deepEqual(ownIds(readJson(carrierFile(homes))), ['cli-fixture/context', 'cli-fixture/startup', 'cli-other/startup'])
})

test('apply against a held write lock exits 1 with a lock-busy verdict and writes nothing (decision 0007)', (t) => {
  const homes = tempHomes(t)
  mkdirSync(homes.units, { recursive: true })
  const lockFile = path.join(homes.units, 'write.lock')
  // A fresh lock held by a live process (this test itself): unbreakable, so
  // the child polls until its timeout and then reports lock-busy.
  writeFileSync(lockFile, `${JSON.stringify({ token: 'held-elsewhere', pid: process.pid, at: new Date().toISOString() })}\n`)

  const r = hookUnits(['apply', manifest, '--host', HOST, '--json'], homes)
  assert.equal(r.status, 1, r.stderr)
  const body = JSON.parse(r.stdout)
  assert.equal(body.verdicts.length, 1)
  assert.equal(body.verdicts[0].code, 'lock-busy')
  assert.match(body.verdicts[0].message, /write\.lock/)
  assert.match(body.verdicts[0].message, new RegExp(`holder pid ${process.pid}`))
  assert.match(body.verdicts[0].message, /nothing was written/)
  assert.deepEqual(body.changes, [])
  assert.deepEqual(body.conflicts, [])
  assert.equal(existsSync(carrierFile(homes)), false, 'no carrier was written')
  assert.equal(existsSync(path.join(homes.units, 'registry.json')), false, 'no registry was written')
  assert.equal(existsSync(`${carrierFile(homes)}.hook-units-base`), false, 'no receipt was written')
  assert.equal(JSON.parse(readFileSync(lockFile, 'utf8')).token, 'held-elsewhere', "the holder's lock is untouched")
})

test('writes outside the temp directory are refused without --allow-real-carriers', (t) => {
  // Different drives make path.relative return an absolute path, which is "outside" too.
  const relative = path.relative(os.tmpdir(), root)
  const insideTemp = relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
  if (insideTemp) {
    t.skip('this checkout itself lives under the temp directory, so "outside" cannot be arranged')
    return
  }
  // A scratch home outside the temp directory, inside the checkout, removed afterwards.
  const scratch = mkdtempSync(path.join(root, '.guard-'))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  const homes = { home: path.join(scratch, 'user'), units: path.join(scratch, 'units') }
  const profile = readJson(path.join(root, 'profiles', `${HOST}.json`))
  const realStyleCarrier = path.normalize(profile.config.carriers.user.path.replace('{home}', homes.home))

  const refused = hookUnits(['apply', manifest, '--host', HOST, '--json'], homes)
  assert.equal(refused.status, 1)
  const body = JSON.parse(refused.stdout)
  assert.equal(body.verdicts[0].code, 'write-refused')
  assert.deepEqual(body.effectiveTargets, [])
  assert.deepEqual(body.skippedTargets, [{ host: HOST, scope: 'user', project: null, reason: 'write-refused' }])
  assert.match(body.verdicts[0].message, /--allow-real-carriers/)
  assert.deepEqual(body.changes, [])
  assert.equal(existsSync(realStyleCarrier), false, 'nothing was written')

  // A project directory outside the temp directory is refused the same way.
  const project = path.join(scratch, 'project')
  const projectRefused = hookUnits(['apply', manifest, '--host', HOST, '--scope', 'project', '--project', project, '--json'], homes)
  assert.equal(projectRefused.status, 1)
  assert.equal(JSON.parse(projectRefused.stdout).verdicts[0].code, 'write-refused')
  assert.equal(existsSync(project), false)

  // The flag lifts the refusal; a plan never needed it.
  const allowed = hookUnits(['apply', manifest, '--host', HOST, '--allow-real-carriers', '--json'], homes)
  assert.equal(allowed.status, 0, allowed.stderr)
  assert.equal(existsSync(realStyleCarrier), true)
  const plan = hookUnits(['plan', manifest, '--host', HOST, '--json'], homes)
  assert.equal(plan.status, 0, plan.stderr)
})

test('exec translates a general-protocol provider for the host', (t) => {
  const homes = tempHomes(t)
  assert.equal(hookUnits(['apply', manifest, '--host', HOST, '--json'], homes).status, 0)
  const payload = {
    session_id: 's-1',
    transcript_path: 't.jsonl',
    cwd: fixtures,
    hook_event_name: 'PostToolUse',
    tool_name: 'Edit',
    tool_input: { file_path: 'D:/work/a.md', old_string: 'a', new_string: 'b' },
  }
  const r = hookUnits(['exec', '--host', HOST, '--unit', UNIT], homes, JSON.stringify(payload))
  assert.equal(r.status, 0, r.stderr)
  const out = JSON.parse(r.stdout)
  assert.equal(out.hookSpecificOutput.hookEventName, 'PostToolUse')
  assert.equal(out.hookSpecificOutput.additionalContext, 'seen file.modify on zcode')
})

// --- a unit the entry cannot resolve ------------------------------------------
//
// CLI spec §5: the entry has no onError to translate by, so it reports a
// failure — exit 1, one line naming the id — and the host
// applies the landed entry's own failure policy. A unit declared onError
// "block" lands with one, so a fail-closed unit does not pass silently when
// its registry record or its manifest is lost.

test('exec on an unknown unit reports a failure naming the id', (t) => {
  const homes = tempHomes(t)
  const r = hookUnits(['exec', '--host', HOST, '--unit', 'cli-fixture/none'], homes, '{}')
  assert.equal(r.status, 1)
  assert.equal(r.stdout, '')
  assert.match(r.stderr, /cli-fixture\/none/)
})

test('exec reports a failure when a registered manifest is gone', (t) => {
  const homes = tempHomes(t)
  // The manifest lives in the temp home so that removing it touches no fixture.
  const copy = path.join(homes.units, 'provider', 'hook-units.json')
  mkdirSync(path.dirname(copy), { recursive: true })
  cpSync(manifest, copy)
  assert.equal(hookUnits(['apply', copy, '--host', HOST, '--json'], homes).status, 0)
  rmSync(copy)
  const r = hookUnits(['exec', '--host', HOST, '--unit', UNIT], homes, '{}')
  assert.equal(r.status, 1)
  assert.equal(r.stdout, '')
  assert.match(r.stderr, new RegExp(`"${UNIT}" was not found in the registry`))
})

test('exec reports a failure when the registry itself is unreadable', (t) => {
  const homes = tempHomes(t)
  assert.equal(hookUnits(['apply', manifest, '--host', HOST, '--json'], homes).status, 0)
  writeFileSync(path.join(homes.units, 'registry.json'), '{ not json')
  const r = hookUnits(['exec', '--host', HOST, '--unit', UNIT], homes, '{}')
  assert.equal(r.status, 1)
  assert.equal(r.stdout, '')
  assert.match(r.stderr, /^\[hook-units\] internal error: registry .* is not valid JSON/)
})

// --- runtime output cap -------------------------------------------------------
//
// A host profile can declare maxOutputBytes: output over the cap is not
// consumed by the host and leaves no record anywhere, so the entry says so once
// on stderr and still hands the stdout over unchanged. The runs go through the
// real executable with the oversize fixture (see the exec tests above).

// The oversize launcher asserts the two home overrides in the child env before
// spawning and forwards the provider's sizing variable.
function execOversize(homes, args, input, extraEnv = {}) {
  const env = { ...process.env, HOOK_UNITS_HOME: homes.units, HOOK_UNITS_USER_HOME: homes.home, ...extraEnv }
  assert.ok(env.HOOK_UNITS_HOME.startsWith(os.tmpdir()), 'the units home override must lie under the temp directory')
  assert.ok(env.HOOK_UNITS_USER_HOME.startsWith(os.tmpdir()), 'the user home override must lie under the temp directory')
  return hookUnits(args, homes, input, extraEnv)
}

function blobPayload() {
  return JSON.stringify({
    hook_event_name: 'PostToolUse',
    session_id: 's-1',
    cwd: fixtures,
    tool_name: 'Read',
    tool_input: { file_path: 'D:/work/a.md' },
  })
}

// The stdout the entry must hand over for blob.mjs's provider output: the
// strict translation keeps the object as-is on both hosts under test.
function translatedBlob(fillBytes) {
  return `${JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'x'.repeat(fillBytes) },
  })}\n`
}

test('exec on zcode notes an output over the host cap on stderr and hands the stdout over unchanged', (t) => {
  const homes = tempHomes(t)
  assert.equal(hookUnits(['apply', oversizeManifest, '--host', HOST, '--json'], homes).status, 0)
  const fillBytes = 40000
  const r = execOversize(homes, ['exec', '--host', HOST, '--unit', 'cli-fixture/blob'], blobPayload(), {
    BLOB_BYTES: String(fillBytes),
  })
  assert.equal(r.status, 0, r.stderr)
  const expected = translatedBlob(fillBytes)
  const handed = Buffer.byteLength(expected, 'utf8')
  assert.ok(handed > 32768, `the translated output must be over the cap, got ${handed} bytes`)
  assert.equal(r.stdout, expected, 'stdout must stay byte-identical to the translated provider output')
  assert.deepEqual(r.stderr.split('\n').filter((line) => line !== ''), [
    `[hook-units] output is ${handed} bytes, over this host's maxOutputBytes cap of 32768 bytes; the host will discard the output`,
  ])
})

test('exec on zcode stays quiet when the output is just under the cap', (t) => {
  const homes = tempHomes(t)
  assert.equal(hookUnits(['apply', oversizeManifest, '--host', HOST, '--json'], homes).status, 0)
  const fillBytes = 32600
  const r = execOversize(homes, ['exec', '--host', HOST, '--unit', 'cli-fixture/blob'], blobPayload(), {
    BLOB_BYTES: String(fillBytes),
  })
  assert.equal(r.status, 0, r.stderr)
  const expected = translatedBlob(fillBytes)
  assert.ok(Buffer.byteLength(expected, 'utf8') < 32768, 'the translated output must sit under the cap')
  assert.equal(r.stdout, expected)
  assert.equal(r.stderr, '')
})

test('exec on a host without a cap (claude-code) stays quiet even for a very large output', (t) => {
  const homes = tempHomes(t)
  assert.equal(hookUnits(['apply', oversizeManifest, '--host', 'claude-code', '--json'], homes).status, 0)
  const fillBytes = 40000
  const r = execOversize(homes, ['exec', '--host', 'claude-code', '--unit', 'cli-fixture/blob'], blobPayload(), {
    BLOB_BYTES: String(fillBytes),
  })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout, translatedBlob(fillBytes))
  assert.equal(r.stderr, '')
})

test('exec exit 2 on zcode keeps stderr as the provider reason only', (t) => {
  const homes = tempHomes(t)
  assert.equal(hookUnits(['apply', oversizeManifest, '--host', HOST, '--json'], homes).status, 0)
  const payload = JSON.stringify({
    hook_event_name: 'PreToolUse',
    session_id: 's-1',
    cwd: fixtures,
    tool_name: 'Bash',
    tool_input: { command: 'ls' },
  })
  const r = execOversize(homes, ['exec', '--host', HOST, '--unit', 'cli-fixture/exit2'], payload)
  assert.equal(r.status, 2)
  assert.equal(r.stdout, '')
  assert.equal(r.stderr, 'the provider blocks this call\n')
})
