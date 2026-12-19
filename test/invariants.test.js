// Mechanical guards for the five invariants of docs/scope.md, where they are
// expressible in code:
//   (1) single source      - apply + remove restores the carrier bytes
//   (2) identity first     - every written entry parses to exactly its id
//   (3) nothing silently lost - every unit appears in exactly one change,
//                              verdict or conflict
//   (4) star-only          - no quoted host id literal anywhere under lib/
//   (5) validate before write - fatal runs write nothing (see also the
//                              zero-write cases in test/land.test.js)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { land, retract } from '../lib/land.js'
import { loadProfile } from '../lib/profile.js'
import { parseOwnEntry } from '../lib/compile.js'
import { readCarrier } from '../lib/carrier.js'
import { tempHome, makeCtx } from './helpers/temp-home.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const loadManifest = (file) => ({
  path: path.resolve(file),
  manifest: JSON.parse(readFileSync(file, 'utf8')),
})
const BASIC = loadManifest(path.join(here, 'fixtures', 'land', 'basic', 'hook-units.json'))
const serialize = (doc) => `${JSON.stringify(doc, null, 2)}\n`
const PROFILES = { zcode: loadProfile('zcode'), codex: loadProfile('codex') }

// Invariant 4: the code never branches on a host id - no quoted host literal
// anywhere under lib/ (profiles under profiles/ are data and are not scanned).
test('invariant star-only: no quoted host id literal under lib/', () => {
  const offenders = []
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const file = path.join(dir, name)
      if (statSync(file).isDirectory()) {
        walk(file)
        continue
      }
      if (!file.endsWith('.js')) continue
      const text = readFileSync(file, 'utf8')
      const re = /['"](zcode|codex|copilot|gemini|kiro|claude-code)['"]/g
      let match
      while ((match = re.exec(text)) != null) {
        const line = text.slice(0, match.index).split('\n').length
        offenders.push(`${path.relative(root, file)}:${line}`)
      }
    }
  }
  walk(path.join(root, 'lib'))
  assert.deepEqual(offenders, [])
})

// Invariants 1 and 2 in one scenario: land the controlled fixture on the two
// hosts it declares, retract it, and compare bytes; foreign entries must
// survive untouched and unparseable, ours must parse to declared ids only.
test('invariant single source + identity first: apply/remove is byte-identical and entries parse to their ids', (t) => {
  const { userHome } = tempHome(t, 'invariants')
  const profiles = PROFILES
  const ctx = makeCtx()
  const zcodeCarrier = path.join(userHome, '.zcode', 'cli', 'config.json')
  const codexCarrier = path.join(userHome, '.codex', 'hooks.json')
  const foreign = { type: 'command', command: 'stay.exe', timeoutMs: 3 }
  const pristineZcode = serialize({ hooks: { enabled: true, events: { PreToolUse: [{ matcher: 'Bash', hooks: [foreign] }] } } })
  const pristineCodex = serialize({ description: 'seed', hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'orca.cmd' }] }] } })
  mkdirSync(path.dirname(zcodeCarrier), { recursive: true })
  writeFileSync(zcodeCarrier, pristineZcode)
  mkdirSync(path.dirname(codexCarrier), { recursive: true })
  writeFileSync(codexCarrier, pristineCodex)

  const result = land({ manifests: [BASIC], profiles: [profiles.zcode, profiles.codex], scope: 'user', ctx })
  assert.equal(result.fatal, false)

  // Invariant 2: every entry in both carriers parses to exactly an id this
  // run declared; no foreign entry parses; no id sits on two entries.
  const declared = new Set(BASIC.manifest.units.map((u) => u.id))
  for (const [file, profile] of [
    [zcodeCarrier, profiles.zcode],
    [codexCarrier, profiles.codex],
  ]) {
    const read = readCarrier(profile, 'user', { home: userHome })
    assert.equal(read.canonical, true)
    const table = read.hooks.events ?? read.hooks
    const seen = []
    for (const value of Object.values(table)) {
      if (!Array.isArray(value)) continue
      for (const group of value) {
        const entries = Array.isArray(group?.hooks) ? group.hooks : [group]
        for (const entry of entries) {
          const id = parseOwnEntry(entry, profile)
          if (id == null) continue
          assert.equal(declared.has(id), true, `entry parses to undeclared id ${id}`)
          seen.push(id)
        }
      }
    }
    assert.equal(seen.length, new Set(seen).size, 'an id appears in more than one entry')
    assert.equal(seen.length > 0, true, 'no landed entry found in the carrier')
  }

  // Invariant 1: remove with no foreign edits restores the exact bytes.
  const removed = retract({ manifests: [BASIC], profiles: [profiles.zcode, profiles.codex], scope: 'user', ctx })
  assert.equal(removed.fatal, false)
  assert.equal(readFileSync(zcodeCarrier, 'utf8'), pristineZcode)
  assert.equal(readFileSync(codexCarrier, 'utf8'), pristineCodex)
})

// Invariant 3: with the controlled fixture (no warnings), every unit of the
// manifest appears exactly once per run host across changes, verdicts and
// conflicts. Follow-up info verdicts (trust-required) are follow-ups, not loss
// reports, and carrier-level rows (unit "*") are not unit reports: excluded.
test('invariant nothing silently lost: every unit appears in exactly one change, verdict or conflict', (t) => {
  tempHome(t, 'invariants-lost')
  const profiles = PROFILES
  const ctx = makeCtx()
  const result = land({ manifests: [BASIC], profiles: [profiles.zcode, profiles.codex], scope: 'user', ctx })
  assert.equal(result.fatal, false)
  const counts = new Map()
  const count = (key) => counts.set(key, (counts.get(key) ?? 0) + 1)
  for (const change of result.changes) count(`${change.unit}@${change.host}`)
  for (const conflict of result.conflicts) count(`${conflict.unit}@${conflict.host}`)
  for (const verdict of result.verdicts) {
    if (verdict.code === 'trust-required') continue
    if (verdict.unit === '*' || verdict.host === '*' || verdict.unit === '(carrier)') continue
    count(`${verdict.unit}@${verdict.host}`)
  }
  const expected = []
  for (const unit of BASIC.manifest.units) {
    // The appearance universe is unit x run host: a host the unit does not
    // declare still reports exactly one host-not-allowed verdict.
    for (const host of ['zcode', 'codex']) expected.push(`${unit.id}@${host}`)
  }
  assert.deepEqual([...counts.keys()].sort(), expected.sort())
  for (const [key, n] of counts) assert.equal(n, 1, `${key} appears ${n} times`)
})

// Invariant 5: a run with a fatal verdict writes nothing. The full zero-write
// matrix (fatal in two-manifest runs, cross-manifest duplicates, install
// conflicts, plan dry runs) lives in test/land.test.js; this guards the core.
test('invariant validate before write: a fatal manifest leaves every file byte-identical', (t) => {
  const { userHome } = tempHome(t, 'invariants-fatal')
  const profiles = PROFILES
  const ctx = makeCtx()
  const foreign = { type: 'command', command: 'stay.exe' }
  const pristine = serialize({ hooks: { enabled: true, events: { PreToolUse: [{ matcher: 'Bash', hooks: [foreign] }] } } })
  const carrier = path.join(userHome, '.zcode', 'cli', 'config.json')
  mkdirSync(path.dirname(carrier), { recursive: true })
  writeFileSync(carrier, pristine)
  // The id prefix does not match the provider: schema-invalid, fatal.
  const broken = {
    path: path.join(userHome, 'broken-manifest.json'),
    manifest: {
      formatVersion: 1,
      provider: 'land-x',
      units: [{ id: 'zz/nope', event: 'Stop', run: ['a.exe'] }],
    },
  }
  const result = land({ manifests: [BASIC, broken], profiles: [profiles.zcode], scope: 'user', ctx })
  assert.equal(result.fatal, true)
  assert.equal(result.changes.length, 0)
  assert.equal(readFileSync(carrier, 'utf8'), pristine)
  assert.equal(existsSync(path.join(userHome, '.hook-units', 'registry.json')), false)
  assert.equal(existsSync(`${carrier}.hook-units-base`), false)
})
