// End-to-end converge and list-orphan tests through the real executable.
// Every command runs as a child process with both home overrides pointing at a
// temporary directory — asserted to be present and under the system temp
// directory before spawning — so the registry, the receipts and the host
// carriers of this machine are never touched. converge re-applies the registry;
// its per-manifest semantics are apply's, so the tests reuse the cli fixtures.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const cli = path.join(root, 'bin', 'cli.js')
const fixtures = path.join(root, 'test', 'fixtures', 'cli')
const HOST = 'zcode'
const UNIT = 'cli-fixture/context'
const STARTUP = 'cli-fixture/startup'
const OTHER_UNIT = 'cli-other/startup'

function tempHomes(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hook-units-converge-'))
  assert.ok(dir.startsWith(os.tmpdir()), 'the temporary home must lie under the temp directory')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return { home: path.join(dir, 'user'), units: path.join(dir, 'units'), dir }
}

function hookUnits(args, homes, { underTempdir = true } = {}) {
  const env = { ...process.env, HOOK_UNITS_HOME: homes.units, HOOK_UNITS_USER_HOME: homes.home }
  // The safety rule every spawning test must enforce: both home
  // overrides are present in the child's env — a parent that sets them but
  // does not hand them on is how a real carrier once got touched — and lie
  // under the temp directory. The carrier-gate test is the one exception to
  // the location half: it simulates a real carrier by pointing the home
  // outside the temp directory on purpose (the way test/cli.test.js does).
  assert.ok(env.HOOK_UNITS_HOME != null && env.HOOK_UNITS_HOME !== '', 'HOOK_UNITS_HOME must be in the child env')
  assert.ok(env.HOOK_UNITS_USER_HOME != null && env.HOOK_UNITS_USER_HOME !== '', 'HOOK_UNITS_USER_HOME must be in the child env')
  if (underTempdir) {
    assert.ok(env.HOOK_UNITS_HOME.startsWith(os.tmpdir()), 'the units home override must lie under the temp directory')
    assert.ok(env.HOOK_UNITS_USER_HOME.startsWith(os.tmpdir()), 'the user home override must lie under the temp directory')
  }
  return spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8' })
}

// Manifest copies inside the temp home: converge re-reads the files the
// registry points at, so the tests must never register a fixture in place.
function copyManifest(homes, fixture, name) {
  const file = path.join(homes.dir, name)
  cpSync(path.join(fixtures, fixture), file)
  return file
}

function carrierFile(homes, host = HOST) {
  const profile = readJson(path.join(root, 'profiles', `${host}.json`))
  return path.normalize(profile.config.carriers.user.path.replace('{home}', homes.home))
}

function projectCarrierFile(homes, project) {
  const profile = readJson(path.join(root, 'profiles', `${HOST}.json`))
  return path
    .normalize(profile.config.carriers.project.path.replace('{home}', homes.home).replace('{project}', path.resolve(project)))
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

const ALL_OWN_IDS = [UNIT, STARTUP, OTHER_UNIT].sort()

test('converge re-applies two registered manifests with no changes as all keep', (t) => {
  const homes = tempHomes(t)
  const a = copyManifest(homes, 'hook-units.json', 'a.json')
  const b = copyManifest(homes, 'other.json', 'b.json')
  assert.equal(hookUnits(['apply', a, '--host', HOST, '--json'], homes).status, 0)
  assert.equal(hookUnits(['apply', b, '--host', HOST, '--json'], homes).status, 0)

  const r = hookUnits(['converge', '--host', HOST, '--json'], homes)
  assert.equal(r.status, 0, r.stderr)
  const body = JSON.parse(r.stdout)
  assert.deepEqual(Object.keys(body).sort(), [
    'effectiveTargets', 'manifests', 'operation', 'requestedTargets', 'results', 'schema', 'skippedTargets', 'status', 'summary', 'verdicts',
  ])
  assert.equal(body.schema, 'hook-units/converge-report@1')
  assert.equal(body.operation, 'converge')
  assert.equal(body.status, 'ok')
  assert.deepEqual(body.verdicts, [])
  assert.equal(body.results.length, 2)
  assert.equal(body.results[0].manifest, a)
  assert.equal(body.results[0].scope, 'user')
  assert.deepEqual(body.results[0].hosts, [HOST])
  assert.equal('project' in body.results[0], false, 'user-scope results carry no project')
  assert.deepEqual(body.results[0].changes.map((c) => [c.unit, c.action]).sort(), [
    [UNIT, 'keep'],
    [STARTUP, 'keep'],
  ])
  assert.deepEqual(body.results[1].changes.map((c) => [c.unit, c.action]), [[OTHER_UNIT, 'keep']])
  for (const one of body.results) assert.deepEqual(one.conflicts, [])
  assert.deepEqual(body.summary, { installs: 2, withErrors: 0, withConflicts: 0, exitCode: 0 })
  assert.deepEqual(ownIds(readJson(carrierFile(homes))), ALL_OWN_IDS)

  const text = hookUnits(['converge', '--host', HOST], homes)
  assert.equal(text.status, 0, text.stderr)
  assert.match(text.stdout, /converge: 2 install\(s\) processed, 0 with errors, 0 with conflicts/)
})

test('converge lands an update after a registered manifest changed', (t) => {
  const homes = tempHomes(t)
  const a = copyManifest(homes, 'hook-units.json', 'a.json')
  assert.equal(hookUnits(['apply', a, '--host', HOST, '--json'], homes).status, 0)
  const manifest = readJson(a)
  manifest.units[0].timeoutMs = 7777
  writeFileSync(a, `${JSON.stringify(manifest, null, 2)}\n`)

  const r = hookUnits(['converge', '--json'], homes)
  assert.equal(r.status, 0, r.stderr)
  const body = JSON.parse(r.stdout)
  assert.deepEqual(body.results[0].changes.filter((c) => c.action !== 'keep'), [
    { unit: UNIT, host: HOST, scope: 'user', action: 'update' },
  ])
  const file = carrierFile(homes)
  assert.equal(findEntry(readJson(file), UNIT).timeoutMs, 9777, 'the change landed (7777 ms + the 2000 ms entry overhead)')
  assert.ok(findEntry(readJson(file), STARTUP), 'the untouched unit is still landed')
})

test('converge with a deleted or broken manifest reports the install, removes nothing, still converges the rest', (t) => {
  const homes = tempHomes(t)
  const a = copyManifest(homes, 'hook-units.json', 'a.json')
  const b = copyManifest(homes, 'other.json', 'b.json')
  assert.equal(hookUnits(['apply', a, '--host', HOST, '--json'], homes).status, 0)
  assert.equal(hookUnits(['apply', b, '--host', HOST, '--json'], homes).status, 0)
  const file = carrierFile(homes)
  const receipt = `${file}.hook-units-base`
  const registryFile = path.join(homes.units, 'registry.json')
  const before = [file, receipt, registryFile].map((f) => readFileSync(f))
  rmSync(a)

  const r = hookUnits(['converge', '--json'], homes)
  assert.equal(r.status, 1, 'a bad manifest drives the exit code (cli spec section 3)')
  const body = JSON.parse(r.stdout)
  assert.deepEqual(body.verdicts, [], 'the run-level verdict list carries no install-scoped verdict (cli spec section 4)')
  assert.equal(body.summary.installs, 2, 'the other install was still processed')
  assert.equal(body.summary.withErrors, 1)
  assert.equal(body.summary.exitCode, 1)
  const gone = body.results[0]
  assert.equal(gone.manifest, a)
  assert.deepEqual(gone.verdicts.map((v) => v.code), ['manifest-missing'])
  assert.equal(gone.verdicts[0].level, 'error')
  assert.match(gone.verdicts[0].message, /nothing was removed/)
  assert.deepEqual(gone.changes, [], 'the broken install was not removed or rewritten')
  assert.deepEqual(gone.conflicts, [])
  assert.deepEqual(body.results[1].changes.map((c) => [c.unit, c.action]), [[OTHER_UNIT, 'keep']])
  assert.deepEqual(ownIds(readJson(file)), ALL_OWN_IDS, 'no entry was retracted')
  assert.equal(readJson(registryFile).installs.length, 2, 'the registry still knows both installs')
  assert.deepEqual([file, receipt, registryFile].map((f) => readFileSync(f)), before, 'nothing on disk changed')

  // A manifest that exists but does not parse gets the same treatment.
  writeFileSync(a, '{"formatVersion": 1, "provider": ')
  const broken = hookUnits(['converge', '--json'], homes)
  assert.equal(broken.status, 1)
  const bbody = JSON.parse(broken.stdout)
  assert.deepEqual(bbody.results[0].verdicts.map((v) => v.code), ['manifest-unreadable'])
  assert.deepEqual(bbody.results[0].changes, [])
  assert.deepEqual(ownIds(readJson(file)), ALL_OWN_IDS)
})

test('converge --host only selects installs serving that host', (t) => {
  const homes = tempHomes(t)
  const a = copyManifest(homes, 'hook-units.json', 'a.json')
  const b = copyManifest(homes, 'other.json', 'b.json')
  assert.equal(hookUnits(['apply', a, '--host', HOST, '--json'], homes).status, 0)
  assert.equal(hookUnits(['apply', b, '--host', HOST, '--json'], homes).status, 0)

  const none = hookUnits(['converge', '--host', 'codex', '--json'], homes)
  assert.equal(none.status, 0, none.stderr)
  const noneBody = JSON.parse(none.stdout)
  assert.equal(noneBody.schema, 'hook-units/converge-report@1')
  assert.equal(noneBody.status, 'ok')
  assert.deepEqual(noneBody.requestedTargets, [{ host: 'codex', scope: '*', project: null }])
  assert.equal(noneBody.results.length, 0)
  assert.equal(noneBody.skippedTargets.length, 1)
  const both = hookUnits(['converge', '--host', HOST, '--json'], homes)
  assert.equal(both.status, 0, both.stderr)
  assert.equal(JSON.parse(both.stdout).summary.installs, 2)
})

test('converge filter flag misuse exits 1 with the usage', (t) => {
  const homes = tempHomes(t)
  const project = hookUnits(['converge', '--project', homes.dir, '--json'], homes)
  assert.equal(project.status, 1)
  assert.equal(JSON.parse(project.stdout).error.code, 'usage-error')
  assert.match(JSON.parse(project.stdout).error.message, /--project needs --scope project/)
  const scope = hookUnits(['converge', '--scope', 'both', '--json'], homes)
  assert.equal(scope.status, 1)
  assert.equal(JSON.parse(scope.stdout).error.code, 'usage-error')
  assert.match(JSON.parse(scope.stdout).error.message, /--scope must be "user" or "project"/)
  const host = hookUnits(['converge', '--host', 'nobody', '--json'], homes)
  assert.equal(host.status, 1)
  assert.equal(JSON.parse(host.stdout).error.code, 'usage-error')
  assert.match(JSON.parse(host.stdout).error.message, /unknown host "nobody"/)
})

test('converge --dry-run reports the plan and writes nothing', (t) => {
  const homes = tempHomes(t)
  const a = copyManifest(homes, 'hook-units.json', 'a.json')
  assert.equal(hookUnits(['apply', a, '--host', HOST, '--json'], homes).status, 0)
  const manifest = readJson(a)
  manifest.units[0].timeoutMs = 7777
  writeFileSync(a, `${JSON.stringify(manifest, null, 2)}\n`)
  const file = carrierFile(homes)
  const receipt = `${file}.hook-units-base`
  const registryFile = path.join(homes.units, 'registry.json')
  const before = [file, receipt, registryFile].map((f) => readFileSync(f))

  const r = hookUnits(['converge', '--dry-run', '--json'], homes)
  assert.equal(r.status, 0, r.stderr)
  const body = JSON.parse(r.stdout)
  assert.equal(body.results[0].changes.some((c) => c.action === 'update' && c.unit === UNIT), true)
  assert.deepEqual(body.summary, { installs: 1, withErrors: 0, withConflicts: 0, exitCode: 0 })
  assert.deepEqual([file, receipt, registryFile].map((f) => readFileSync(f)), before, 'the dry run wrote nothing')
})

test('converge refuses real carriers without --allow-real-carriers and converges with it', (t) => {
  // Different drives make path.relative return an absolute path, which is "outside" too.
  const relative = path.relative(os.tmpdir(), root)
  const insideTemp = relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
  if (insideTemp) {
    t.skip('this checkout itself lives under the temp directory, so "outside" cannot be arranged')
    return
  }
  // A scratch home outside the temp directory, inside the checkout, removed afterwards.
  const scratch = mkdtempSync(path.join(root, '.guard-converge-'))
  t.after(() => rmSync(scratch, { recursive: true, force: true }))
  const homes = { home: path.join(scratch, 'user'), units: path.join(scratch, 'units'), dir: scratch }
  const gate = { underTempdir: false } // this test's home is outside temp on purpose
  const a = copyManifest(homes, 'hook-units.json', 'a.json')
  assert.equal(hookUnits(['apply', a, '--host', HOST, '--allow-real-carriers', '--json'], homes, gate).status, 0)
  const file = carrierFile(homes)
  const before = readFileSync(file)

  const refused = hookUnits(['converge', '--json'], homes, gate)
  assert.equal(refused.status, 1)
  const body = JSON.parse(refused.stdout)
  assert.equal(body.verdicts.length, 1)
  assert.equal(body.verdicts[0].code, 'write-refused')
  assert.match(body.verdicts[0].message, /--allow-real-carriers/)
  assert.deepEqual(body.results, [], 'nothing was processed')
  assert.deepEqual(body.summary, { installs: 0, withErrors: 0, withConflicts: 0, exitCode: 1 })
  assert.deepEqual(readFileSync(file), before, 'nothing was written')

  const allowed = hookUnits(['converge', '--allow-real-carriers', '--json'], homes, gate)
  assert.equal(allowed.status, 0, allowed.stderr)
  assert.equal(JSON.parse(allowed.stdout).summary.installs, 1)
})

test('converge on an empty registry is a clean no-op', (t) => {
  const homes = tempHomes(t)
  const r = hookUnits(['converge', '--json'], homes)
  assert.equal(r.status, 0, r.stderr)
  const body = JSON.parse(r.stdout)
  assert.equal(body.schema, 'hook-units/converge-report@1')
  assert.equal(body.operation, 'converge')
  assert.equal(body.status, 'ok')
  assert.deepEqual(body.requestedTargets, [{ host: '*', scope: '*', project: null }])
  assert.deepEqual(body.results, [])
  assert.equal(existsSync(path.join(homes.units, 'registry.json')), false, 'no registry was created')

  const text = hookUnits(['converge'], homes)
  assert.equal(text.status, 0, text.stderr)
  assert.match(text.stdout, /no matching registered installs; nothing to converge/)
})

test('list reports a landed entry whose install left the registry as unregistered', (t) => {
  const homes = tempHomes(t)
  const a = copyManifest(homes, 'hook-units.json', 'a.json')
  const b = copyManifest(homes, 'other.json', 'b.json')
  assert.equal(hookUnits(['apply', a, '--host', HOST, '--json'], homes).status, 0)
  assert.equal(hookUnits(['apply', b, '--host', HOST, '--json'], homes).status, 0)

  // Unregister b only: its entry stays in the carrier, parsing as one of ours,
  // with no install left for this host and scope.
  const registryFile = path.join(homes.units, 'registry.json')
  const registry = readJson(registryFile)
  registry.installs = registry.installs.filter((install) => !install.units.includes(OTHER_UNIT))
  writeFileSync(registryFile, `${JSON.stringify(registry, null, 2)}\n`)

  const listed = hookUnits(['list', '--host', HOST, '--json'], homes)
  assert.equal(listed.status, 0, listed.stderr, 'list is read-only: an orphan is a report, not a failure')
  const rows = JSON.parse(listed.stdout).rows
  const orphan = rows.find((row) => row.unit === OTHER_UNIT)
  assert.ok(orphan, 'the unregistered entry got a row')
  assert.equal(orphan.state, 'unregistered')
  assert.equal(orphan.desired, false)
  assert.equal(orphan.live, true)
  assert.equal(orphan.base, true, 'the receipt still knows the entry')
  assert.match(orphan.note, /re-apply the manifest that declares it/)
  assert.match(orphan.note, /remove works from the registry/)
  for (const unit of [UNIT, STARTUP]) assert.equal(rows.find((row) => row.unit === unit).state, 'keep')

  const text = hookUnits(['list', '--host', HOST], homes)
  assert.equal(text.status, 0, text.stderr)
  assert.match(text.stdout, new RegExp(`${OTHER_UNIT} .*unregistered`))
  assert.match(text.stdout, /re-apply the manifest that declares it/)
})

// --- decision-table outcomes across installs ---------------------------------
//
// converge's per-install semantics are apply's, so the edited-conflict and
// recovery rows of the merge decision table must come out of a converge run
// exactly as they do from apply, with the run summary and exit code folded
// over the installs (cli spec section 3: fatal beats conflict).

test('a conflicted install exits 2, reports withConflicts and keeps the live entry', (t) => {
  const homes = tempHomes(t)
  const a = copyManifest(homes, 'hook-units.json', 'a.json')
  assert.equal(hookUnits(['apply', a, '--host', HOST, '--json'], homes).status, 0)
  const file = carrierFile(homes)
  const doc = readJson(file)
  const entry = findEntry(doc, UNIT)
  assert.ok(entry, 'the own entry is in the carrier')
  entry.timeoutMs = 987654
  writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`)

  const r = hookUnits(['converge', '--json'], homes)
  assert.equal(r.status, 2, 'a conflict after the write is exit 2 (cli spec section 3)')
  const body = JSON.parse(r.stdout)
  assert.deepEqual(body.verdicts, [], 'conflicts are reported as conflicts, not run-level verdicts')
  assert.deepEqual(body.summary, { installs: 1, withErrors: 0, withConflicts: 1, exitCode: 2 })
  assert.deepEqual(body.results[0].conflicts.map((c) => ({ kind: c.kind, unit: c.unit })), [
    { kind: 'edited', unit: UNIT },
  ])
  assert.equal(findEntry(readJson(file), UNIT).timeoutMs, 987654, 'the host edit survives')
})

test('a fatal install outranks a conflicted one: exit 1 with both reported', (t) => {
  const homes = tempHomes(t)
  const a = copyManifest(homes, 'hook-units.json', 'a.json')
  const b = copyManifest(homes, 'other.json', 'b.json')
  assert.equal(hookUnits(['apply', a, '--host', HOST, '--json'], homes).status, 0)
  assert.equal(hookUnits(['apply', b, '--host', HOST, '--json'], homes).status, 0)
  // a's live entry is edited into a conflict; b's manifest file disappears.
  const file = carrierFile(homes)
  const doc = readJson(file)
  findEntry(doc, UNIT).timeoutMs = 987654
  writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`)
  rmSync(b)

  const r = hookUnits(['converge', '--json'], homes)
  assert.equal(r.status, 1, 'fatal (missing manifest) outranks the conflict (cli spec section 3)')
  const body = JSON.parse(r.stdout)
  assert.equal(body.summary.installs, 2)
  assert.equal(body.summary.withErrors, 1)
  assert.equal(body.summary.withConflicts, 1)
  assert.equal(body.summary.exitCode, 1)
  const conflicted = body.results[0]
  assert.equal(conflicted.manifest, a)
  assert.deepEqual(conflicted.conflicts.map((c) => c.kind), ['edited'])
  assert.deepEqual(conflicted.changes.filter((c) => c.action !== 'keep'), [], 'the conflicted unit landed nothing')
  const gone = body.results[1]
  assert.equal(gone.manifest, b)
  assert.deepEqual(gone.verdicts.map((v) => v.code), ['manifest-missing'])
  assert.deepEqual(gone.changes, [])
  assert.equal(findEntry(readJson(file), UNIT).timeoutMs, 987654, 'the edit is kept')
  assert.ok(findEntry(readJson(file), OTHER_UNIT), 'the other install was not touched')
})

test('a dry run leaves no lock or temp file in the hook-units home', (t) => {
  const homes = tempHomes(t)
  const a = copyManifest(homes, 'hook-units.json', 'a.json')
  assert.equal(hookUnits(['apply', a, '--host', HOST, '--json'], homes).status, 0)
  const manifest = readJson(a)
  manifest.units[0].timeoutMs = 7777
  writeFileSync(a, `${JSON.stringify(manifest, null, 2)}\n`)
  const before = readdirSync(homes.units).sort()

  const r = hookUnits(['converge', '--dry-run', '--json'], homes)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(JSON.parse(r.stdout).summary.installs, 1, 'a change was pending')
  assert.deepEqual(readdirSync(homes.units).sort(), before, 'no write.lock or temp file appeared')
  assert.equal(existsSync(path.join(homes.units, 'write.lock')), false, 'a dry run takes no write lock')
  assert.equal(findEntry(readJson(carrierFile(homes)), UNIT).timeoutMs, 7000, 'the carrier still holds the old declaration')
})

test('a multi-host install selected through --host is re-applied on both recorded hosts', (t) => {
  const homes = tempHomes(t)
  const a = copyManifest(homes, 'hook-units.json', 'a.json')
  assert.equal(hookUnits(['apply', a, '--host', HOST, '--json'], homes).status, 0)
  assert.equal(hookUnits(['apply', a, '--host', 'claude-code', '--json'], homes).status, 0)
  const registryFile = path.join(homes.units, 'registry.json')
  assert.deepEqual(readJson(registryFile).installs[0].hosts, ['claude-code', 'zcode'])

  const manifest = readJson(a)
  manifest.units[0].timeoutMs = 7777
  writeFileSync(a, `${JSON.stringify(manifest, null, 2)}\n`)

  const r = hookUnits(['converge', '--host', HOST, '--json'], homes)
  assert.equal(r.status, 0, r.stderr)
  const body = JSON.parse(r.stdout)
  assert.equal(body.summary.installs, 1, 'the host filter selected the install')
  assert.deepEqual(body.results[0].hosts, ['claude-code', 'zcode'], 'the recorded hosts are all re-applied')
  assert.deepEqual(
    body.results[0].changes.filter((c) => c.action === 'update').map((c) => c.host).sort(),
    ['claude-code', 'zcode'],
  )
  // zcode carries the timeout in ms, claude-code in whole seconds.
  assert.equal(findEntry(readJson(carrierFile(homes, HOST)), UNIT).timeoutMs, 9777)
  assert.equal(findEntry(readJson(carrierFile(homes, 'claude-code')), UNIT).timeout, 10)
  assert.deepEqual(readJson(registryFile).installs[0].hosts, ['claude-code', 'zcode'], 'the record keeps both hosts')
})

test('converge restores a hand-deleted landed entry as a recovery update', (t) => {
  const homes = tempHomes(t)
  const a = copyManifest(homes, 'hook-units.json', 'a.json')
  assert.equal(hookUnits(['apply', a, '--host', HOST, '--json'], homes).status, 0)
  const file = carrierFile(homes)
  const doc = readJson(file)
  // zcode groups entries per matcher; the fixture's PostToolUse group holds ours.
  doc.hooks.events.PostToolUse[0].hooks.splice(0, 1)
  writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`)
  assert.equal(findEntry(readJson(file), UNIT), null, 'the entry is gone from the carrier')

  const r = hookUnits(['converge', '--json'], homes)
  assert.equal(r.status, 0, r.stderr)
  const body = JSON.parse(r.stdout)
  assert.deepEqual(body.results[0].changes.find((c) => c.unit === UNIT), {
    unit: UNIT,
    host: HOST,
    scope: 'user',
    action: 'update',
    recovery: true,
  })
  const entry = findEntry(readJson(file), UNIT)
  assert.ok(entry, 'the entry was written back')
  assert.equal(entry.timeoutMs, 7000, 'restored from the declaration, not the deletion')
})

test('project scope converge updates the project carrier and honors --host filtering', (t) => {
  const homes = tempHomes(t)
  const project = path.join(homes.dir, 'proj')
  const manifest = {
    formatVersion: 1,
    provider: 'proj-x',
    units: [
      { id: 'proj-x/lint', event: 'PreToolUse', match: { tools: ['Bash'] }, run: ['{node}', '{provider}/noop.mjs'], scope: 'project' },
    ],
  }
  const p = path.join(homes.dir, 'p.json')
  writeFileSync(p, `${JSON.stringify(manifest, null, 2)}\n`)
  assert.equal(hookUnits(['apply', p, '--host', HOST, '--scope', 'project', '--project', project, '--json'], homes).status, 0)
  const file = projectCarrierFile(homes, project)
  assert.equal(findEntry(readJson(file), 'proj-x/lint').timeoutMs, 12000, 'landed with the 10000 ms default + the 2000 ms entry overhead')

  const edited = readJson(p)
  edited.units[0].timeoutMs = 7777
  writeFileSync(p, `${JSON.stringify(edited, null, 2)}\n`)

  const r = hookUnits(['converge', '--scope', 'project', '--project', project, '--json'], homes)
  assert.equal(r.status, 0, r.stderr)
  const body = JSON.parse(r.stdout)
  assert.deepEqual(body.summary, { installs: 1, withErrors: 0, withConflicts: 0, exitCode: 0 })
  assert.equal(body.results[0].scope, 'project')
  assert.equal(body.results[0].project, path.resolve(project), 'the result names its project directory')
  assert.deepEqual(body.results[0].changes.filter((c) => c.action !== 'keep'), [
    { unit: 'proj-x/lint', host: HOST, scope: 'project', action: 'update' },
  ])
  assert.equal(findEntry(readJson(file), 'proj-x/lint').timeoutMs, 9777, 'the project carrier updated')

  const filtered = hookUnits(['converge', '--scope', 'project', '--project', project, '--host', HOST, '--json'], homes)
  assert.equal(filtered.status, 0, filtered.stderr)
  assert.equal(JSON.parse(filtered.stdout).summary.installs, 1, 'the host filter selects the project install')
})

test('converge against a held write lock exits 1 with a run-level lock-busy verdict and writes nothing', (t) => {
  const homes = tempHomes(t)
  const a = copyManifest(homes, 'hook-units.json', 'a.json')
  assert.equal(hookUnits(['apply', a, '--host', HOST, '--json'], homes).status, 0)
  const file = carrierFile(homes)
  const receipt = `${file}.hook-units-base`
  const registryFile = path.join(homes.units, 'registry.json')
  const before = [file, receipt, registryFile].map((f) => readFileSync(f))
  // The CLI exposes no short lock wait, so this pins the default the way the
  // apply test in test/cli.test.js does: a fresh lock held by a live process
  // (this test itself) is unbreakable — the takeover rule does not apply —
  // and the child polls until its timeout and reports lock-busy.
  const lockFile = path.join(homes.units, 'write.lock')
  writeFileSync(lockFile, `${JSON.stringify({ token: 'held-elsewhere', pid: process.pid, at: new Date().toISOString() })}\n`)

  const r = hookUnits(['converge', '--json'], homes)
  assert.equal(r.status, 1, r.stderr)
  const body = JSON.parse(r.stdout)
  assert.equal(body.schema, 'hook-units/converge-report@1', 'a refused run reports in the same shape')
  assert.equal(body.verdicts.length, 1, 'lock-busy is a run-level verdict')
  assert.equal(body.verdicts[0].code, 'lock-busy')
  assert.match(body.verdicts[0].message, /write\.lock/)
  assert.match(body.verdicts[0].message, new RegExp(`holder pid ${process.pid}`))
  assert.deepEqual(body.results, [], 'no install was processed')
  assert.deepEqual(body.summary, { installs: 0, withErrors: 0, withConflicts: 0, exitCode: 1 })
  assert.deepEqual([file, receipt, registryFile].map((f) => readFileSync(f)), before, 'nothing on disk changed')
  assert.equal(JSON.parse(readFileSync(lockFile, 'utf8')).token, 'held-elsewhere', "the holder's lock is untouched")
})

test('the list report carries its schema id', (t) => {
  const homes = tempHomes(t)
  const listed = hookUnits(['list', '--json'], homes)
  assert.equal(listed.status, 0, listed.stderr)
  const body = JSON.parse(listed.stdout)
  assert.equal(body.schema, 'hook-units/list-report@1')
  assert.equal(body.operation, 'list')
  assert.equal(body.status, 'ok')
  assert.deepEqual(body.rows, [])
})
