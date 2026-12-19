// End-to-end landing engine tests in temporary homes with the real profiles:
// apply/re-apply, plan, conflicts, recovery, removal byte identity, multi-
// manifest coexistence, fatal zero-write runs, scope handling, anchors,
// resolveUnit, listState and the foreign-script note.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, unlinkSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { land, listState, resolveUnit, retract } from '../lib/land.js'
import { loadProfile } from '../lib/profile.js'
import { parseOwnEntry } from '../lib/compile.js'
import { pointerGet, readCarrier, serializeDoc } from '../lib/carrier.js'
import { readRegistry, registryFile } from '../lib/registry.js'
import { readReceipt, receiptFileFor } from '../lib/receipt.js'
import { makeCtx, tempHome } from './helpers/temp-home.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const landFixture = (name) => path.join(here, 'fixtures', 'land', name, 'hook-units.json')
const carrierFixture = (name) => path.join(here, 'fixtures', 'carriers', name)

function loadManifest(file) {
  return { path: path.resolve(file), manifest: JSON.parse(readFileSync(file, 'utf8')) }
}

function setup(t, label) {
  const env = tempHome(t, label)
  const profiles = {
    zcode: loadProfile('zcode'),
    codex: loadProfile('codex'),
    copilot: loadProfile('copilot'),
  }
  return { ...env, profiles, ctx: makeCtx() }
}

// Carrier locations under the temporary user home.
const zcodeCarrierIn = (userHomeDir) => path.join(userHomeDir, '.zcode', 'cli', 'config.json')
const codexCarrierIn = (userHomeDir) => path.join(userHomeDir, '.codex', 'hooks.json')
const copilotCarrierIn = (userHomeDir) => path.join(userHomeDir, '.copilot', 'hooks', 'hook-units.json')

function seedCarrier(file, doc) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, serializeDoc(doc))
  return serializeDoc(doc)
}

function verdictCodes(result, { code, host, unit } = {}) {
  return result.verdicts.filter(
    (v) => (code == null || v.code === code) && (host == null || v.host === host) && (unit == null || v.unit === unit),
  )
}

const BASIC = loadManifest(landFixture('basic'))
const OTHER = loadManifest(landFixture('other'))
const PROJ = loadManifest(landFixture('project-scope'))
const ANCHORS = loadManifest(landFixture('anchors'))
const FLAT = loadManifest(landFixture('flat'))

test('apply lands on both hosts; the carrier parses and the entries sit under the pointer; re-apply is all keep', (t) => {
  const { userHome: userHomeDir, profiles, ctx } = setup(t, 'apply')
  const first = land({ manifests: [BASIC], profiles: [profiles.zcode, profiles.codex], scope: 'user', ctx })
  assert.equal(first.fatal, false)
  assert.deepEqual(first.conflicts, [])
  assert.equal(first.changes.filter((c) => c.action === 'add').length, 4)

  // ZCode carrier: grouped layout, events under the "events" key, pointer /hooks.
  const zcodeDoc = JSON.parse(readFileSync(zcodeCarrierIn(userHomeDir), 'utf8'))
  assert.equal(zcodeDoc.hooks.enabled, true)
  const postGroups = zcodeDoc.hooks.events.PostToolUse
  const landed = postGroups[0].hooks[0]
  assert.equal(parseOwnEntry(landed, profiles.zcode), 'land-a/post-edit')
  assert.deepEqual(pointerGet(zcodeDoc, '/hooks/events/PostToolUse/0/hooks/0'), landed)

  // Codex carrier: shell command string, pointer /hooks.
  const codexDoc = JSON.parse(readFileSync(codexCarrierIn(userHomeDir), 'utf8'))
  const codexEntry = codexDoc.hooks.PostToolUse[0].hooks[0]
  assert.equal(parseOwnEntry(codexEntry, profiles.codex), 'land-a/post-edit')
  assert.equal(codexEntry.timeout, 12) // 10000 + 2000 overhead, seconds

  // Receipts exist next to the carriers and record the applied entries.
  const zcodeReceipt = readReceipt(zcodeCarrierIn(userHomeDir))
  assert.deepEqual(Object.keys(zcodeReceipt.ids).sort(), ['land-a/failure-notify', 'land-a/post-edit', 'land-a/session-start'])
  assert.deepEqual(zcodeReceipt.ids['land-a/post-edit'].applied, landed)

  // Registry: one install, hosts where units landed, sorted unit ids.
  const registry = readRegistry()
  assert.equal(registry.installs.length, 1)
  assert.deepEqual(registry.installs[0].hosts, ['codex', 'zcode'])
  assert.deepEqual(registry.installs[0].units, ['land-a/failure-notify', 'land-a/post-edit', 'land-a/session-start'])
  assert.equal(registry.installs[0].scope, 'user')
  assert.match(registry.installs[0].installedAt, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(registry.installs[0].contentDigest.algorithm, 'sha256')
  assert.match(registry.installs[0].contentDigest.manifest, /^sha256:[0-9a-f]{64}$/)
  assert.match(registry.installs[0].contentDigest.provider, /^sha256:[0-9a-f]{64}$/)
  assert.match(registry.installs[0].contentDigest.units['land-a/post-edit'], /^sha256:[0-9a-f]{64}$/)
  const listed = listState({ profiles: [profiles.zcode], scope: 'user', ctx })
  const listedPostEdit = listed.find((row) => row.unit === 'land-a/post-edit')
  assert.equal(listedPostEdit.contentChanged, false)
  assert.equal(listedPostEdit.contentDigest.unit, registry.installs[0].contentDigest.units['land-a/post-edit'])

  // The codex carrier is trust-admitted: the add there carries a trust verdict.
  const trust = verdictCodes(first, { code: 'trust-required', host: 'codex' })
  assert.deepEqual(trust.map((v) => v.unit), ['land-a/post-edit'])
  assert.equal(trust[0].scope, 'user')
  assert.equal(verdictCodes(first, { code: 'trust-required', host: 'zcode' }).length, 0)

  // Skips are reported: host-not-allowed info and a host-mapping error.
  assert.equal(verdictCodes(first, { code: 'host-not-allowed', host: 'codex', unit: 'land-a/session-start' }).length, 1)
  assert.equal(verdictCodes(first, { code: 'event-unsupported', host: 'codex', unit: 'land-a/failure-notify' }).length, 1)

  // Re-apply: every unit keeps; no new trust verdicts; bytes stay canonical.
  const before = readFileSync(zcodeCarrierIn(userHomeDir), 'utf8')
  const second = land({ manifests: [BASIC], profiles: [profiles.zcode, profiles.codex], scope: 'user', ctx })
  assert.deepEqual(second.changes.map((c) => c.action), ['keep', 'keep', 'keep', 'keep'])
  assert.deepEqual(second.conflicts, [])
  assert.equal(verdictCodes(second, { code: 'trust-required' }).length, 0)
  assert.equal(readFileSync(zcodeCarrierIn(userHomeDir), 'utf8'), before)

  // listState reports keep for the landed units.
  const rows = listState({ profiles: [profiles.zcode], scope: 'user', ctx })
  const unitRows = rows.filter((r) => r.unit.startsWith('land-a/'))
  assert.equal(unitRows.length, 3)
  for (const row of unitRows) {
    assert.equal(row.desired, true)
    assert.equal(row.live, true)
    assert.equal(row.base, true)
    assert.equal(row.state, 'keep')
  }
})

test('plan (dryRun) computes changes and writes nothing', (t) => {
  const { userHome: userHomeDir, profiles, ctx } = setup(t, 'plan')
  const result = land({ manifests: [BASIC], profiles: [profiles.zcode, profiles.codex], scope: 'user', ctx, dryRun: true })
  assert.equal(result.dryRun, true)
  assert.equal(result.changes.filter((c) => c.action === 'add').length, 4)
  // Dry run shows the trust follow-up for planned adds on the trust carrier.
  assert.equal(verdictCodes(result, { code: 'trust-required', host: 'codex' }).length, 1)
  assert.equal(existsSync(zcodeCarrierIn(userHomeDir)), false)
  assert.equal(existsSync(codexCarrierIn(userHomeDir)), false)
  assert.equal(existsSync(registryFile()), false)
  assert.equal(existsSync(receiptFileFor(zcodeCarrierIn(userHomeDir))), false)
})

test('list reports provider or unit content changes without changing the v1 state vocabulary', (t) => {
  const { profiles, ctx, root } = setup(t, 'content-change')
  const manifestPath = path.join(root, 'content-change.json')
  const manifest = structuredClone(BASIC.manifest)
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))
  const applied = land({ manifests: [{ path: manifestPath, manifest }], profiles: [profiles.zcode], scope: 'user', ctx })
  assert.equal(applied.fatal, false)
  manifest.units[0].timeoutMs = 6000
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))
  const row = listState({ profiles: [profiles.zcode], scope: 'user', ctx }).find((item) => item.unit === 'land-a/post-edit')
  assert.equal(row.state, 'update')
  assert.equal(row.contentChanged, true)
  assert.match(row.note, /content differs from the registered digest/)
})

test('a host edit of a live entry is an edited conflict: live kept, receipt conflicted', (t) => {
  const { userHome: userHomeDir, profiles, ctx } = setup(t, 'edit')
  land({ manifests: [BASIC], profiles: [profiles.zcode], scope: 'user', ctx })
  const file = zcodeCarrierIn(userHomeDir)
  const doc = JSON.parse(readFileSync(file, 'utf8'))
  doc.hooks.events.PostToolUse[0].hooks[0].timeoutMs = 9999
  writeFileSync(file, serializeDoc(doc))

  const result = land({ manifests: [BASIC], profiles: [profiles.zcode], scope: 'user', ctx })
  assert.equal(result.fatal, false)
  assert.equal(result.conflicts.length, 1)
  assert.equal(result.conflicts[0].unit, 'land-a/post-edit')
  assert.equal(result.conflicts[0].kind, 'edited')
  assert.equal(result.conflicts[0].host, 'zcode')
  // The live entry is kept exactly as edited.
  const after = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(after.hooks.events.PostToolUse[0].hooks[0].timeoutMs, 9999)
  // The other two units keep.
  assert.deepEqual(result.changes.filter((c) => c.action === 'keep').map((c) => c.unit).sort(), [
    'land-a/failure-notify',
    'land-a/session-start',
  ])
  // The receipt records the conflict.
  const receipt = readReceipt(file)
  assert.equal(receipt.ids['land-a/post-edit'].conflicted, true)
  assert.equal(receipt.ids['land-a/session-start'].conflicted, false)
  // listState shows the conflict.
  const rows = listState({ profiles: [profiles.zcode], scope: 'user', ctx })
  assert.equal(rows.find((r) => r.unit === 'land-a/post-edit').state, 'edited-conflict')
})

// An alternate spelling of the running node: a directory junction (a symlink
// elsewhere) inside a temporary home, so the re-spelling needs no 8.3 names.
function alternateNode(root) {
  const link = path.join(root, 'node-dir')
  symlinkSync(path.dirname(process.execPath), link, process.platform === 'win32' ? 'junction' : 'dir')
  return path.join(link, path.basename(process.execPath))
}

// Re-spell the interpreter of every own entry in a carrier's event table:
// the argv form holds the bare path, the shell form holds it inside the
// command string.
function respellOwn(profile, table, spelling) {
  for (const groups of Object.values(table)) {
    for (const group of groups) {
      for (const hook of group.hooks ?? []) {
        if (parseOwnEntry(hook, profile) != null) hook.command = hook.command.replace(process.execPath, spelling)
      }
    }
  }
}

test('another writer re-spelling node is not a host edit: keep, retract works, the carrier is not rewritten', (t) => {
  const { root, userHome: userHomeDir, profiles, ctx } = setup(t, 'respelled')
  land({ manifests: [BASIC], profiles: [profiles.zcode, profiles.codex], scope: 'user', ctx })
  const spelling = alternateNode(root)
  assert.notEqual(spelling, process.execPath)

  // A second writer may use an alternate path to the same node.
  const zfile = zcodeCarrierIn(userHomeDir)
  const zdoc = JSON.parse(readFileSync(zfile, 'utf8'))
  respellOwn(profiles.zcode, zdoc.hooks.events, spelling)
  writeFileSync(zfile, serializeDoc(zdoc))
  const cfile = codexCarrierIn(userHomeDir)
  const cdoc = JSON.parse(readFileSync(cfile, 'utf8'))
  respellOwn(profiles.codex, cdoc.hooks, spelling)
  writeFileSync(cfile, serializeDoc(cdoc))
  const before = { z: readFileSync(zfile, 'utf8'), c: readFileSync(cfile, 'utf8') }
  assert.equal(before.z.includes(path.basename(spelling)), true)
  assert.equal(before.c.includes(path.basename(spelling)), true)

  // list keeps every landed entry on both hosts (the rows for units codex
  // cannot take are not live and are not looked at here).
  const rows = listState({ profiles: [profiles.zcode, profiles.codex], scope: 'user', ctx })
  const live = rows.filter((r) => r.unit.startsWith('land-a/') && r.live)
  assert.equal(live.length, 4)
  assert.deepEqual(live.map((r) => r.state), ['keep', 'keep', 'keep', 'keep'])

  // Re-apply: all keep, no conflict, and the carrier bytes stay as the other
  // writer left them (this project does not rewrite a spelling).
  const again = land({ manifests: [BASIC], profiles: [profiles.zcode, profiles.codex], scope: 'user', ctx })
  assert.deepEqual(again.conflicts, [])
  assert.deepEqual(again.changes.map((c) => c.action), ['keep', 'keep', 'keep', 'keep'])
  assert.equal(readFileSync(zfile, 'utf8'), before.z)
  assert.equal(readFileSync(cfile, 'utf8'), before.c)

  // Retract removes the entries instead of reporting a host edit.
  const gone = retract({ manifests: [BASIC], profiles: [profiles.zcode, profiles.codex], scope: 'user', ctx })
  assert.deepEqual(gone.conflicts, [])
  assert.deepEqual(gone.changes.filter((c) => c.action === 'remove').map((c) => c.unit).sort(), [
    'land-a/failure-notify',
    'land-a/post-edit',
    'land-a/post-edit',
    'land-a/session-start',
  ])
  assert.deepEqual(readRegistry().installs, [])
})

test('a different interpreter is still a host edit', (t) => {
  const { root, userHome: userHomeDir, profiles, ctx } = setup(t, 'other-interpreter')
  land({ manifests: [BASIC], profiles: [profiles.zcode], scope: 'user', ctx })
  const file = zcodeCarrierIn(userHomeDir)
  const doc = JSON.parse(readFileSync(file, 'utf8'))
  // An existing file that is not node: a real change, not a spelling.
  const other = path.join(root, 'other-node.exe')
  writeFileSync(other, 'not node')
  doc.hooks.events.PostToolUse[0].hooks[0].command = other
  writeFileSync(file, serializeDoc(doc))

  const result = land({ manifests: [BASIC], profiles: [profiles.zcode], scope: 'user', ctx })
  assert.equal(result.conflicts.length, 1)
  assert.equal(result.conflicts[0].kind, 'edited')
  assert.equal(result.conflicts[0].unit, 'land-a/post-edit')
  const rows = listState({ profiles: [profiles.zcode], scope: 'user', ctx })
  assert.equal(rows.find((r) => r.unit === 'land-a/post-edit').state, 'edited-conflict')
})

test('deleting the live entry makes the next apply a recovery', (t) => {
  const { userHome: userHomeDir, profiles, ctx } = setup(t, 'recovery')
  land({ manifests: [BASIC], profiles: [profiles.zcode], scope: 'user', ctx })
  const file = zcodeCarrierIn(userHomeDir)
  const doc = JSON.parse(readFileSync(file, 'utf8'))
  doc.hooks.events.PostToolUse[0].hooks.splice(0, 1)
  writeFileSync(file, serializeDoc(doc))

  const result = land({ manifests: [BASIC], profiles: [profiles.zcode], scope: 'user', ctx })
  const recovery = result.changes.find((c) => c.unit === 'land-a/post-edit')
  assert.equal(recovery.action, 'update')
  assert.equal(recovery.recovery, true)
  const after = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(parseOwnEntry(after.hooks.events.PostToolUse[0].hooks[0], profiles.zcode), 'land-a/post-edit')
})

test('apply then remove restores the carrier bytes when nothing foreign changed', (t) => {
  const { userHome: userHomeDir, profiles, ctx } = setup(t, 'remove-bytes')
  const foreign = { type: 'command', command: 'foreign-tool.exe', timeoutMs: 3 }
  const pristineText = seedCarrier(zcodeCarrierIn(userHomeDir), {
    hooks: { enabled: true, events: { PreToolUse: [{ matcher: 'Bash', hooks: [foreign] }] } },
  })

  land({ manifests: [BASIC], profiles: [profiles.zcode], scope: 'user', ctx })
  assert.notEqual(readFileSync(zcodeCarrierIn(userHomeDir), 'utf8'), pristineText)

  const result = retract({ manifests: [BASIC], profiles: [profiles.zcode], scope: 'user', ctx })
  assert.equal(result.fatal, false)
  assert.deepEqual(result.changes.filter((c) => c.action === 'remove').map((c) => c.unit).sort(), [
    'land-a/failure-notify',
    'land-a/post-edit',
    'land-a/session-start',
  ])
  assert.equal(readFileSync(zcodeCarrierIn(userHomeDir), 'utf8'), pristineText)
  assert.deepEqual(readRegistry().installs, [])
  assert.deepEqual(readReceipt(zcodeCarrierIn(userHomeDir)).ids, {})
})

test('two manifests on one carrier do not overwrite each other', (t) => {
  const { userHome: userHomeDir, profiles, ctx } = setup(t, 'coexist')
  land({ manifests: [BASIC], profiles: [profiles.zcode], scope: 'user', ctx })
  land({ manifests: [OTHER], profiles: [profiles.zcode], scope: 'user', ctx })
  const file = zcodeCarrierIn(userHomeDir)
  let doc = JSON.parse(readFileSync(file, 'utf8'))
  const allIds = []
  for (const groups of Object.values(doc.hooks.events)) {
    for (const group of groups) {
      for (const entry of group.hooks) {
        const id = parseOwnEntry(entry, profiles.zcode)
        if (id != null) allIds.push(id)
      }
    }
  }
  assert.deepEqual(allIds.sort(), [
    'land-a/failure-notify',
    'land-a/post-edit',
    'land-a/session-start',
    'land-b/prompt-guard',
    'land-b/tool-watch',
  ])
  assert.equal(readRegistry().installs.length, 2)

  // Re-applying one manifest leaves the other's entries and receipt alone.
  land({ manifests: [BASIC], profiles: [profiles.zcode], scope: 'user', ctx })
  doc = JSON.parse(readFileSync(file, 'utf8'))
  const stillThere = []
  for (const groups of Object.values(doc.hooks.events)) {
    for (const group of groups) {
      for (const entry of group.hooks) {
        const id = parseOwnEntry(entry, profiles.zcode)
        if (id?.startsWith('land-b/')) stillThere.push(id)
      }
    }
  }
  assert.deepEqual(stillThere.sort(), ['land-b/prompt-guard', 'land-b/tool-watch'])
  const receipt = readReceipt(file)
  assert.notEqual(receipt.ids['land-b/prompt-guard'], undefined)
})

test('a fatal manifest in a two-manifest run means zero writes', (t) => {
  const { userHome: userHomeDir, profiles, ctx } = setup(t, 'fatal')
  const foreign = { type: 'command', command: 'keep.exe' }
  const pristineText = seedCarrier(zcodeCarrierIn(userHomeDir), {
    hooks: { enabled: true, events: { PreToolUse: [{ matcher: 'Bash', hooks: [foreign] }] } },
  })
  const brokenDir = mkdtempSync(path.join(os.tmpdir(), 'hook-units-broken-'))
  t.after(() => rmSync(brokenDir, { recursive: true, force: true }))
  const broken = {
    path: path.join(brokenDir, 'hook-units.json'),
    manifest: {
      formatVersion: 1,
      provider: 'land-x',
      units: [
        { id: 'land-x/dup', event: 'Stop', run: ['a.exe'], hosts: ['zcode'] },
        { id: 'land-x/dup', event: 'Stop', run: ['b.exe'], hosts: ['zcode'] },
      ],
    },
  }
  const result = land({ manifests: [BASIC, broken], profiles: [profiles.zcode], scope: 'user', ctx })
  assert.equal(result.fatal, true)
  assert.equal(verdictCodes(result, { code: 'duplicate-id' }).length > 0, true)
  assert.equal(existsSync(zcodeCarrierIn(userHomeDir)), true)
  assert.equal(readFileSync(zcodeCarrierIn(userHomeDir), 'utf8'), pristineText)
  assert.equal(existsSync(registryFile()), false)
  assert.equal(existsSync(receiptFileFor(zcodeCarrierIn(userHomeDir))), false)
})

test('a host-mapping error skips only that unit', (t) => {
  const { userHome: userHomeDir, profiles, ctx } = setup(t, 'host-error')
  const result = land({ manifests: [BASIC], profiles: [profiles.codex], scope: 'user', ctx })
  assert.equal(result.fatal, false)
  // post-edit landed; failure-notify skipped with its verdict; session-start not declared.
  assert.deepEqual(result.changes.map((c) => c.unit), ['land-a/post-edit'])
  assert.equal(verdictCodes(result, { code: 'event-unsupported', unit: 'land-a/failure-notify' }).length, 1)
  const doc = JSON.parse(readFileSync(codexCarrierIn(userHomeDir), 'utf8'))
  assert.equal(parseOwnEntry(doc.hooks.PostToolUse[0].hooks[0], profiles.codex), 'land-a/post-edit')
  assert.deepEqual(readRegistry().installs[0].hosts, ['codex'])
})

test('a duplicate id across two manifests is fatal with zero writes', (t) => {
  const { userHome: userHomeDir, profiles, ctx } = setup(t, 'dup-run')
  const pristineText = seedCarrier(zcodeCarrierIn(userHomeDir), {
    hooks: { enabled: true, events: {} },
  })
  const twinDir = mkdtempSync(path.join(os.tmpdir(), 'hook-units-twin-'))
  t.after(() => rmSync(twinDir, { recursive: true, force: true }))
  const twin = {
    path: path.join(twinDir, 'hook-units.json'),
    manifest: {
      formatVersion: 1,
      provider: 'land-a',
      units: [{ id: 'land-a/post-edit', event: 'PostToolUse', run: ['x.exe'], hosts: ['zcode'] }],
    },
  }
  const result = land({ manifests: [BASIC, twin], profiles: [profiles.zcode], scope: 'user', ctx })
  assert.equal(result.fatal, true)
  assert.equal(verdictCodes(result, { code: 'duplicate-id' }).length > 0, true)
  assert.equal(existsSync(registryFile()), false)
  assert.equal(readFileSync(zcodeCarrierIn(userHomeDir), 'utf8'), pristineText)
})

test('re-applying with a different scope is an install-conflict and writes nothing', (t) => {
  const { userHome: userHomeDir, profiles, ctx } = setup(t, 'scope-conflict')
  const project = mkdtempSync(path.join(os.tmpdir(), 'hook-units-proj-'))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  land({ manifests: [PROJ], profiles: [profiles.zcode], scope: 'user', ctx })
  const result = land({ manifests: [PROJ], profiles: [profiles.zcode], scope: 'project', project, ctx })
  assert.equal(result.fatal, true)
  assert.equal(verdictCodes(result, { code: 'install-conflict' }).length, 1)
  assert.match(result.verdicts.find((v) => v.code === 'install-conflict').message, /remove it first/)
  assert.equal(existsSync(path.join(project, '.zcode', 'config.json')), false)

  // The reverse direction: project first, then user scope is refused too.
  const second = tempHome(t, 'scope-conflict-2')
  const project2 = mkdtempSync(path.join(os.tmpdir(), 'hook-units-proj2-'))
  t.after(() => rmSync(project2, { recursive: true, force: true }))
  land({ manifests: [PROJ], profiles: [profiles.zcode], scope: 'project', project: project2, ctx })
  const result2 = land({ manifests: [PROJ], profiles: [profiles.zcode], scope: 'user', ctx })
  assert.equal(result2.fatal, true)
  assert.equal(existsSync(zcodeCarrierIn(second.userHome)), false)
})

test('project scope lands in the project carrier and skips user-scope units', (t) => {
  const { userHome: userHomeDir, profiles, ctx } = setup(t, 'project')
  const project = mkdtempSync(path.join(os.tmpdir(), 'hook-units-proj3-'))
  t.after(() => rmSync(project, { recursive: true, force: true }))
  const result = land({ manifests: [PROJ], profiles: [profiles.zcode], scope: 'project', project, ctx })
  assert.equal(result.fatal, false)
  assert.equal(verdictCodes(result, { code: 'scope-skipped', unit: 'land-c/user-note' }).length, 1)
  const projectFile = path.join(project, '.zcode', 'config.json')
  const doc = JSON.parse(readFileSync(projectFile, 'utf8'))
  assert.equal(parseOwnEntry(doc.hooks.events.PreToolUse[0].hooks[0], profiles.zcode), 'land-c/project-lint')
  // The user carrier was never touched.
  assert.equal(existsSync(zcodeCarrierIn(userHomeDir)), false)
  const install = readRegistry().installs[0]
  assert.equal(install.scope, 'project')
  assert.equal(install.project, path.resolve(project))
  assert.deepEqual(install.units, ['land-c/project-lint', 'land-c/user-note'])
  // listState with the project scope finds the row.
  const rows = listState({ profiles: [profiles.zcode], scope: 'project', project, ctx })
  assert.deepEqual(rows.map((r) => r.unit), ['land-c/project-lint'])
  assert.equal(rows[0].state, 'keep')
})

test('user anchors land a unit; without them the unit is skipped with placeholder-unknown', (t) => {
  const { userHome: userHomeDir, profiles } = setup(t, 'anchors')
  const withAnchors = makeCtx({ au: 'C:/anchored', 'skills-root': 'C:/skills' })
  const good = land({ manifests: [ANCHORS], profiles: [profiles.zcode], scope: 'user', ctx: withAnchors })
  assert.equal(good.fatal, false)
  assert.deepEqual(good.changes.filter((c) => c.action === 'add').map((c) => c.unit).sort(), ['land-d/anchor-tool', 'land-d/skills-tool'])
  const doc = JSON.parse(readFileSync(zcodeCarrierIn(userHomeDir), 'utf8'))
  assert.equal(parseOwnEntry(doc.hooks.events.SessionStart[0].hooks[0], profiles.zcode), 'land-d/anchor-tool')

  // Fresh home, no anchors: both units reference unknown placeholders.
  const env2 = setup(t, 'anchors-none')
  const bad = land({ manifests: [ANCHORS], profiles: [env2.profiles.zcode], scope: 'user', ctx: env2.ctx })
  assert.deepEqual(bad.changes, [])
  assert.equal(verdictCodes(bad, { code: 'placeholder-unknown', unit: 'land-d/skills-tool' }).length, 1)
  assert.equal(existsSync(zcodeCarrierIn(env2.userHome)), false)
})

test('resolveUnit returns the effective unit with user anchors expanded', (t) => {
  const { home } = setup(t, 'resolve')
  const manifestPath = landFixture('anchors')
  mkdirSync(path.dirname(registryFile()), { recursive: true })
  writeFileSync(
    registryFile(),
    JSON.stringify({
      version: 1,
      installs: [
        {
          manifest: path.resolve(manifestPath),
          hosts: ['zcode'],
          units: ['land-d/anchor-tool', 'land-d/skills-tool'],
          scope: 'user',
          installedAt: '2026-12-14T00:00:00.000Z',
        },
      ],
    }),
  )
  writeFileSync(
    path.join(home, 'config.json'),
    JSON.stringify({ version: 1, anchors: { au: 'C:/anchored', 'skills-root': 'C:/skills' }, hosts: ['zcode'] }),
  )
  const resolved = resolveUnit('zcode', 'land-d/anchor-tool')
  assert.notEqual(resolved, null)
  assert.deepEqual(resolved.unit.run, ['{node}', 'C:/anchored/tool.mjs'])
  assert.equal(resolved.unit.event, 'SessionStart')
  assert.equal(resolved.providerDir, path.dirname(path.resolve(manifestPath)))
  assert.equal(resolved.scope, 'user')
  assert.equal(resolved.manifest.provider, 'land-d')
  assert.equal(resolveUnit('zcode', 'land-d/missing'), null)
  assert.equal(resolveUnit('codex', 'land-d/anchor-tool'), null)
})

test('listState notes a foreign entry running the same script (ADR 0005 hazard)', (t) => {
  const { userHome: userHomeDir, profiles, ctx } = setup(t, 'note')
  const foreign = {
    type: 'process',
    command: process.execPath,
    enabled: true,
    args: ['D:/elsewhere/hook.mjs'],
    timeoutMs: 100,
  }
  seedCarrier(zcodeCarrierIn(userHomeDir), {
    hooks: { enabled: true, events: { UserPromptSubmit: [{ hooks: [foreign] }] } },
  })
  const idiomaticFile = path.join(here, 'fixtures', 'providers', 'idiomatic', 'hook-units.json')
  land({ manifests: [loadManifest(idiomaticFile)], profiles: [profiles.zcode], scope: 'user', ctx })
  const rows = listState({ profiles: [profiles.zcode], scope: 'user', ctx })
  const row = rows.find((r) => r.unit === 'idiomatic/translate-me')
  assert.equal(row.state, 'keep')
  assert.match(row.note, /hook\.mjs/)
  assert.match(row.note, /duplicate landing/)

  // Without the foreign entry there is no note.
  const env2 = setup(t, 'note-none')
  seedCarrier(zcodeCarrierIn(env2.userHome), { hooks: { enabled: true, events: {} } })
  land({ manifests: [loadManifest(idiomaticFile)], profiles: [env2.profiles.zcode], scope: 'user', ctx: env2.ctx })
  const rows2 = listState({ profiles: [env2.profiles.zcode], scope: 'user', ctx: env2.ctx })
  assert.equal(rows2.find((r) => r.unit === 'idiomatic/translate-me').note, undefined)
})

test('a trust-admitted carrier reports trust-required on add/update, plan, and never on keep/remove', (t) => {
  const { profiles } = setup(t, 'trust')
  const trustProfile = structuredClone(profiles.zcode)
  trustProfile.config.carriers.user.admission = 'trust'
  const ctx = makeCtx()
  const first = land({ manifests: [BASIC], profiles: [trustProfile], scope: 'user', ctx })
  assert.deepEqual(
    verdictCodes(first, { code: 'trust-required' }).map((v) => v.unit).sort(),
    ['land-a/failure-notify', 'land-a/post-edit', 'land-a/session-start'],
  )
  const second = land({ manifests: [BASIC], profiles: [trustProfile], scope: 'user', ctx })
  assert.equal(verdictCodes(second, { code: 'trust-required' }).length, 0)
  const plan = land({ manifests: [BASIC], profiles: [trustProfile], scope: 'user', ctx, dryRun: true })
  assert.equal(verdictCodes(plan, { code: 'trust-required' }).length, 0) // all keeps, nothing planned
  const removal = retract({ manifests: [BASIC], profiles: [trustProfile], scope: 'user', ctx })
  assert.equal(verdictCodes(removal, { code: 'trust-required' }).length, 0)
})

test('the flat layout host lands entries with folded matchers and the envelope version', (t) => {
  const { userHome: userHomeDir, profiles, ctx } = setup(t, 'flat')
  const result = land({ manifests: [FLAT], profiles: [profiles.copilot], scope: 'user', ctx })
  assert.equal(result.fatal, false)
  assert.equal(result.changes.filter((c) => c.action === 'add').length, 2)
  const doc = JSON.parse(readFileSync(copilotCarrierIn(userHomeDir), 'utf8'))
  assert.equal(doc.version, 1) // fileEnvelope.required filled
  const watch = doc.hooks.PreToolUse[0]
  assert.equal(watch.matcher, 'Bash')
  assert.equal(parseOwnEntry(watch, profiles.copilot), 'land-e/watch')
  assert.equal(watch.timeoutSec, 5) // 3000 + 2000 overhead, seconds
  const bye = doc.hooks.SessionEnd[0]
  assert.equal(parseOwnEntry(bye, profiles.copilot), 'land-e/bye')
  assert.equal('matcher' in bye, false)
})

test('foreign entries of a seeded live codex carrier survive an apply byte-exactly', (t) => {
  const { userHome: userHomeDir, profiles, ctx } = setup(t, 'foreign')
  const seedText = readFileSync(carrierFixture('codex-hooks.json'), 'utf8')
  const seedDoc = JSON.parse(seedText)
  mkdirSync(path.dirname(codexCarrierIn(userHomeDir)), { recursive: true })
  writeFileSync(codexCarrierIn(userHomeDir), seedText)

  land({ manifests: [BASIC], profiles: [profiles.zcode, profiles.codex], scope: 'user', ctx })
  const read = readCarrier(profiles.codex, 'user', { home: userHomeDir })
  assert.equal(read.canonical, true)
  assert.equal(read.doc.description, seedDoc.description)
  // Every original foreign entry is deep-equal to what it was, group and all.
  const after = read.doc.hooks
  for (const [event, groups] of Object.entries(seedDoc.hooks)) {
    assert.deepEqual(after[event].filter((g) => !('matcher' in g && g.matcher === 'Edit|Write')), groups)
  }
  // Our entry joined its own new group.
  const ours = after.PostToolUse.find((g) => g.matcher === 'Edit|Write')
  assert.equal(parseOwnEntry(ours.hooks[0], profiles.codex), 'land-a/post-edit')
})

test('remove works when the manifest file is later deleted or broken', (t) => {
  const { userHome: userHomeDir, profiles, ctx } = setup(t, 'remove-gone')
  const foreign = { type: 'command', command: 'stay.exe' }
  const pristineText = seedCarrier(zcodeCarrierIn(userHomeDir), {
    hooks: { enabled: true, events: { PreToolUse: [{ matcher: 'Bash', hooks: [foreign] }] } },
  })
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'hook-units-gone-'))
  t.after(() => rmSync(tempDir, { recursive: true, force: true }))
  const manifestPath = path.join(tempDir, 'hook-units.json')
  writeFileSync(manifestPath, readFileSync(landFixture('basic'), 'utf8'))
  const applied = { path: manifestPath, manifest: JSON.parse(readFileSync(manifestPath, 'utf8')) }
  land({ manifests: [applied], profiles: [profiles.zcode], scope: 'user', ctx })

  // The manifest file disappears; retraction works from the install record.
  unlinkSync(manifestPath)
  let result = retract({ manifests: [{ path: manifestPath, manifest: null }], profiles: [profiles.zcode], scope: 'user', ctx })
  assert.equal(result.fatal, false)
  assert.deepEqual(result.changes.filter((c) => c.action === 'remove').map((c) => c.unit).sort(), [
    'land-a/failure-notify',
    'land-a/post-edit',
    'land-a/session-start',
  ])
  assert.deepEqual(readRegistry().installs, [])
  assert.equal(readFileSync(zcodeCarrierIn(userHomeDir), 'utf8'), pristineText)

  // Same for a manifest that still exists but was edited into a broken state.
  const env2 = setup(t, 'remove-broken')
  const pristine2 = seedCarrier(zcodeCarrierIn(env2.userHome), {
    hooks: { enabled: true, events: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'stay.exe' }] }] } },
  })
  const brokenPath = path.join(tempDir, 'broken.json')
  writeFileSync(brokenPath, '{ this is not a manifest')
  const applied2 = { path: brokenPath, manifest: JSON.parse(readFileSync(landFixture('basic'), 'utf8')) }
  land({ manifests: [applied2], profiles: [env2.profiles.zcode], scope: 'user', ctx: env2.ctx })
  writeFileSync(brokenPath, '{"formatVersion": 7, "provider": "zz", "units": []}')
  result = retract({ manifests: [{ path: brokenPath, manifest: null }], profiles: [env2.profiles.zcode], scope: 'user', ctx: env2.ctx })
  assert.equal(result.fatal, false)
  assert.deepEqual(readRegistry().installs, [])
  assert.equal(readFileSync(zcodeCarrierIn(env2.userHome), 'utf8'), pristine2)
})

test('remove of a manifest that was never registered is a no-op', (t) => {
  const { userHome: userHomeDir, profiles, ctx } = setup(t, 'remove-noop')
  const pristineText = seedCarrier(zcodeCarrierIn(userHomeDir), {
    hooks: { enabled: true, events: {} },
  })
  const result = retract({ manifests: [BASIC], profiles: [profiles.zcode], scope: 'user', ctx })
  assert.equal(result.fatal, false)
  assert.deepEqual(result.changes, [])
  assert.deepEqual(result.conflicts, [])
  assert.deepEqual(readRegistry().installs, [])
  assert.equal(readFileSync(zcodeCarrierIn(userHomeDir), 'utf8'), pristineText)
})

test('a raced carrier write retracts the changes recorded for that carrier (changes list only what was written)', (t) => {
  const { userHome: userHomeDir, profiles, ctx } = setup(t, 'race')
  const file = zcodeCarrierIn(userHomeDir)
  seedCarrier(file, { hooks: { enabled: true, events: {} } })

  // An external writer that does not take the write lock lands between the
  // engine's carrier read and its write. The profile's layout getter fires
  // inside mergeHooks — strictly after readCarrier and before writeCarrier —
  // and rewrites the carrier file, so the re-read guard must refuse the write.
  const raced = structuredClone(profiles.zcode)
  const layout = raced.config.layout
  const externalText = serializeDoc({
    hooks: { enabled: true, events: {}, foreign: { landed: 'while the run was in progress' } },
  })
  let fired = false
  Object.defineProperty(raced.config, 'layout', {
    get() {
      if (!fired) {
        fired = true
        writeFileSync(file, externalText)
      }
      return layout
    },
  })

  const result = land({ manifests: [BASIC], profiles: [raced], scope: 'user', ctx })
  assert.equal(fired, true, 'the external write fired between the carrier read and its write')
  assert.equal(result.fatal, false)
  assert.deepEqual(result.conflicts.map((c) => c.kind), ['race'])
  assert.equal(result.conflicts[0].host, 'zcode')
  // Nothing was written for this carrier: the external edit is the last write.
  assert.equal(readFileSync(file, 'utf8'), externalText)
  // The three adds recorded before the write are gone; the race conflict stays.
  assert.deepEqual(result.changes, [])
  // No receipt, no registry record: nothing was landed in this run.
  assert.equal(existsSync(`${file}.hook-units-base`), false)
  assert.equal(existsSync(registryFile()), false)
})

test('remove with an edited live entry keeps carrier, receipt and registry byte-identical', (t) => {
  const { userHome: userHomeDir, profiles, ctx } = setup(t, 'remove-edited')
  const file = zcodeCarrierIn(userHomeDir)
  seedCarrier(file, { hooks: { enabled: true, events: {} } })
  const singlePath = path.join(userHomeDir, 'single.json')
  const singleManifest = {
    formatVersion: 1,
    provider: 'single-p',
    units: [
      {
        id: 'single-p/only',
        event: 'PreToolUse',
        match: { tools: ['Bash'] },
        run: ['{node}', '{provider}/hook.mjs'],
        timeoutMs: 5000,
      },
    ],
  }
  writeFileSync(singlePath, serializeDoc(singleManifest))
  const single = { path: singlePath, manifest: singleManifest }
  const landed = land({ manifests: [single], profiles: [profiles.zcode], scope: 'user', ctx })
  assert.equal(landed.fatal, false)
  assert.equal(readRegistry().installs.length, 1)

  // Modify the live entry so it disagrees with the receipt base.
  const carrierDoc = JSON.parse(readFileSync(file, 'utf8'))
  carrierDoc.hooks.events.PreToolUse[0].hooks[0].timeoutMs = 9999
  const carrierBefore = serializeDoc(carrierDoc)
  writeFileSync(file, carrierBefore)
  const receiptBefore = readFileSync(`${file}.hook-units-base`, 'utf8')
  const registryBefore = readFileSync(registryFile(), 'utf8')

  const result = retract({ manifests: [single], profiles: [profiles.zcode], scope: 'user', ctx })
  assert.equal(result.fatal, false)
  assert.deepEqual(result.changes, [])
  assert.equal(result.conflicts.some((c) => c.kind === 'edited'), true)
  assert.equal(readFileSync(file, 'utf8'), carrierBefore)
  assert.equal(readFileSync(`${file}.hook-units-base`, 'utf8'), receiptBefore)
  assert.equal(readFileSync(registryFile(), 'utf8'), registryBefore)
})

test('normal remove retracts the entry, receipt ids and registry record', (t) => {
  const { userHome: userHomeDir, profiles, ctx } = setup(t, 'remove-normal')
  const file = zcodeCarrierIn(userHomeDir)
  const pristine = seedCarrier(file, { hooks: { enabled: true, events: {} } })
  const landed = land({ manifests: [BASIC], profiles: [profiles.zcode], scope: 'user', ctx })
  assert.equal(landed.fatal, false)
  assert.equal(readRegistry().installs.length, 1)

  const result = retract({ manifests: [BASIC], profiles: [profiles.zcode], scope: 'user', ctx })
  assert.equal(result.fatal, false)
  assert.deepEqual(result.conflicts, [])
  assert.equal(result.changes.every((c) => c.action === 'remove'), true)
  assert.equal(result.changes.length > 0, true)
  assert.equal(readFileSync(file, 'utf8'), pristine)
  assert.deepEqual(readReceipt(file).ids, {})
  assert.deepEqual(readRegistry().installs, [])
})

test('remove after live entry was hand-deleted prunes the stale receipt id and registry record', (t) => {
  const { userHome: userHomeDir, profiles, ctx } = setup(t, 'remove-nothing-prune')
  const file = zcodeCarrierIn(userHomeDir)
  const pristine = seedCarrier(file, { hooks: { enabled: true, events: {} } })
  const landed = land({ manifests: [BASIC], profiles: [profiles.zcode], scope: 'user', ctx })
  assert.equal(landed.fatal, false)
  assert.equal(Object.keys(readReceipt(file).ids).length > 0, true)

  // Simulate hand deletion of all landed entries before running remove.
  writeFileSync(file, pristine)

  const result = retract({ manifests: [BASIC], profiles: [profiles.zcode], scope: 'user', ctx })
  assert.equal(result.fatal, false)
  assert.deepEqual(result.conflicts, [])
  assert.deepEqual(readReceipt(file).ids, {})
  assert.deepEqual(readRegistry().installs, [])
})

test('remove folds the receipt base interpreter spelling when launched via an alias to the same node', (t) => {
  const { root, userHome: userHomeDir, profiles, ctx } = setup(t, 'remove-alt-node')
  const file = zcodeCarrierIn(userHomeDir)
  const pristine = seedCarrier(file, { hooks: { enabled: true, events: {} } })
  const singlePath = path.join(userHomeDir, 'single.json')
  const singleManifest = {
    formatVersion: 1,
    provider: 'alias-p',
    units: [
      {
        id: 'alias-p/only',
        event: 'PreToolUse',
        match: { tools: ['Bash'] },
        run: ['{node}', '{provider}/hook.mjs'],
        timeoutMs: 5000,
      },
    ],
  }
  writeFileSync(singlePath, serializeDoc(singleManifest))
  const single = { path: singlePath, manifest: singleManifest }
  const landed = land({ manifests: [single], profiles: [profiles.zcode], scope: 'user', ctx })
  assert.equal(landed.fatal, false)
  assert.equal(readRegistry().installs.length, 1)

  // Retract with the run's own node spelled as an alias of the same binary.
  // The alias is a directory junction, which needs no privilege on Windows
  // (a file symlink is refused without Developer Mode), so the case builds
  // on every host.
  const altNode = alternateNode(root)
  assert.notEqual(altNode, process.execPath)
  const result = retract({
    manifests: [single],
    profiles: [profiles.zcode],
    scope: 'user',
    ctx: { ...ctx, nodePath: altNode },
  })
  assert.equal(result.fatal, false)
  assert.deepEqual(result.conflicts, [])
  assert.deepEqual(result.changes.map((c) => c.action), ['remove'])
  assert.equal(readFileSync(file, 'utf8'), pristine)
  assert.deepEqual(readReceipt(file).ids, {})
  assert.deepEqual(readRegistry().installs, [])
})
