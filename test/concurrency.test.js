// Real-concurrency regression for decision 0007 (the write lock): genuinely
// concurrent hook-units CLI child processes racing on one temporary home.
// Before the lock, registry and receipt blind writes could silently destroy
// other manifests' landings. With the lock every write run is one critical
// section.
// Safety: every spawn asserts both home overrides are present in the child env
// and resolve under os.tmpdir(), and --allow-real-carriers is never passed.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const cli = path.join(root, 'bin', 'cli.js')
const HOST = 'claude-code'
const UNITS_PER_MANIFEST = 10

function scratch(t, label) {
  const dir = mkdtempSync(path.join(os.tmpdir(), `hook-units-${label}-`))
  assert.ok(dir.startsWith(os.tmpdir()), 'the scratch directory must lie under the temp directory')
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  return dir
}

// Both home overrides, injected into the child env explicitly and asserted
// before every spawn (the 2026-12-15 real-carrier incident was a child that
// lost its overrides).
function childEnv(huHome, userHome) {
  const env = { ...process.env, HOOK_UNITS_HOME: huHome, HOOK_UNITS_USER_HOME: userHome }
  for (const name of ['HOOK_UNITS_HOME', 'HOOK_UNITS_USER_HOME']) {
    const rel = path.relative(os.tmpdir(), path.resolve(env[name]))
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`safety: ${name} must resolve under os.tmpdir()`)
    }
  }
  return env
}

function runCli(args, env, tag) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], { env, cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (err += d))
    child.on('close', (code) => resolve({ tag, code, out, err }))
  })
}

function writeManifest(dir, provider, count) {
  mkdirSync(dir, { recursive: true })
  const manifest = {
    formatVersion: 1,
    provider,
    units: Array.from({ length: count }, (_, i) => ({
      id: `${provider}/u${String(i + 1).padStart(3, '0')}`,
      event: 'PostToolUse',
      run: ['{node}', '-e', ''],
    })),
  }
  const file = path.join(dir, 'hook-units.json')
  writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`)
  return file
}

function seedForeignCarrier(file) {
  mkdirSync(path.dirname(file), { recursive: true })
  const doc = {
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'foreign-tool.exe', timeoutMs: 3 }] }] },
  }
  writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`)
  return doc
}

// Entries owned by this tool parse out of the argv form `exec --host <host>
// --unit <id>` (same shape as parseOwnEntry, without importing lib).
function collectOwnIds(node, host, out = []) {
  if (Array.isArray(node)) {
    node.forEach((item) => collectOwnIds(item, host, out))
    return out
  }
  if (node === null || typeof node !== 'object') return out
  if (typeof node.command === 'string' && Array.isArray(node.args)) {
    const tokens = node.args.map(String)
    for (let i = 0; i + 4 < tokens.length + 1; i++) {
      if (tokens[i] === 'exec' && tokens[i + 1] === '--host' && tokens[i + 2] === host && tokens[i + 3] === '--unit') {
        out.push(tokens[i + 4])
      }
    }
  }
  Object.values(node).forEach((value) => collectOwnIds(value, host, out))
  return out
}

function carrierFileIn(userHome) {
  return path.join(userHome, '.claude', 'settings.json')
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

function assertNoTempResidue(huHome, userHome) {
  for (const dir of [huHome, path.dirname(carrierFileIn(userHome))]) {
    assert.deepEqual(
      readdirSync(dir).filter((f) => f.includes('hook-units-tmp') || f.startsWith('write.lock.stale-')),
      [],
      `no temp or stale lock residue in ${dir}`,
    )
  }
  assert.equal(existsSync(path.join(huHome, 'write.lock')), false, 'the write lock is released')
}

test('six concurrent applies of different manifests all land: zero conflicts, every id live once, registry and receipt agree', async (t) => {
  const dir = scratch(t, 'conc-apply')
  const huHome = path.join(dir, 'hu')
  const userHome = path.join(dir, 'home')
  const foreign = seedForeignCarrier(carrierFileIn(userHome))

  const providers = ['pa', 'pb', 'pc', 'pd', 'pe', 'pf']
  const manifests = providers.map((p) => writeManifest(path.join(dir, 'providers', p), p, UNITS_PER_MANIFEST))
  const results = await Promise.all(
    manifests.map((file, i) => runCli(['apply', file, '--host', HOST, '--json'], childEnv(huHome, userHome), `apply-${providers[i]}`)),
  )
  for (const r of results) {
    assert.equal(r.code, 0, `${r.tag} exited 0 (stderr: ${r.err})`)
    const body = JSON.parse(r.out)
    assert.deepEqual(body.conflicts, [], `${r.tag} reported no conflicts`)
    assert.equal(body.verdicts.some((v) => v.code === 'lock-busy'), false)
    assert.equal(
      body.changes.filter((c) => c.action === 'add').length,
      UNITS_PER_MANIFEST,
      `${r.tag} landed all of its units`,
    )
  }

  // The carrier holds every id exactly once, and the foreign entry survived.
  const doc = readJson(carrierFileIn(userHome))
  const liveIds = collectOwnIds(doc, HOST)
  const expected = providers.flatMap((p) => Array.from({ length: UNITS_PER_MANIFEST }, (_, i) => `${p}/u${String(i + 1).padStart(3, '0')}`))
  assert.equal(liveIds.length, expected.length, 'no duplicate entries in the carrier')
  assert.deepEqual([...new Set(liveIds)].sort(), expected.sort(), 'every id is live exactly once')
  assert.deepEqual(doc.hooks.PreToolUse, foreign.hooks.PreToolUse, 'the foreign group is byte-deep-equal to the seed')

  // The registry holds one install per manifest.
  const registry = readJson(path.join(huHome, 'registry.json'))
  assert.equal(registry.installs.length, providers.length)
  assert.deepEqual(
    registry.installs.flatMap((i) => i.units).sort(),
    expected.sort(),
    'the registry records every unit id',
  )

  // The receipt ids equal the live ids.
  const receipt = readJson(`${carrierFileIn(userHome)}.hook-units-base`)
  assert.deepEqual(Object.keys(receipt.ids).sort(), expected.sort())
  assertNoTempResidue(huHome, userHome)
})

test('four concurrent removes of different manifests converge to an empty registry and an empty carrier', async (t) => {
  const dir = scratch(t, 'conc-remove')
  const huHome = path.join(dir, 'hu')
  const userHome = path.join(dir, 'home')
  const foreign = seedForeignCarrier(carrierFileIn(userHome))
  const providers = ['ra', 'rb', 'rc', 'rd']
  const manifests = providers.map((p) => writeManifest(path.join(dir, 'providers', p), p, UNITS_PER_MANIFEST))

  // Setup: land all four serially (their concurrency is the other test's job).
  for (const [i, file] of manifests.entries()) {
    const applied = await runCli(['apply', file, '--host', HOST, '--json'], childEnv(huHome, userHome), `setup-${providers[i]}`)
    assert.equal(applied.code, 0, `setup apply ${providers[i]} exited 0 (stderr: ${applied.err})`)
  }
  const expected = providers.flatMap((p) => Array.from({ length: UNITS_PER_MANIFEST }, (_, i) => `${p}/u${String(i + 1).padStart(3, '0')}`))
  assert.deepEqual([...new Set(collectOwnIds(readJson(carrierFileIn(userHome)), HOST))].sort(), expected.sort())

  const results = await Promise.all(
    manifests.map((file, i) => runCli(['remove', file, '--host', HOST, '--json'], childEnv(huHome, userHome), `remove-${providers[i]}`)),
  )
  for (const r of results) {
    assert.equal(r.code, 0, `${r.tag} exited 0 (stderr: ${r.err})`)
    const body = JSON.parse(r.out)
    assert.deepEqual(body.conflicts, [], `${r.tag} reported no conflicts`)
    assert.equal(
      body.changes.filter((c) => c.action === 'remove').length,
      UNITS_PER_MANIFEST,
      `${r.tag} retracted all of its units`,
    )
  }

  // Convergence: an empty registry, an empty receipt, no own entries in the
  // carrier, the foreign entry untouched.
  assert.deepEqual(readJson(path.join(huHome, 'registry.json')).installs, [])
  const receipt = readJson(`${carrierFileIn(userHome)}.hook-units-base`)
  assert.deepEqual(Object.keys(receipt.ids), [])
  assert.deepEqual(collectOwnIds(readJson(carrierFileIn(userHome)), HOST), [])
  assert.deepEqual(readJson(carrierFileIn(userHome)).hooks.PreToolUse, foreign.hooks.PreToolUse)
  assertNoTempResidue(huHome, userHome)
})
