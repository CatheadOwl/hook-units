// lib/paths.js: env overrides are read at call time, config defaults and
// refusals, and carrier path template rendering.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'

import { hookUnitsHome, loadConfig, renderPath, repoRoot, cliPath, userHome } from '../lib/paths.js'

function withEnv(t, env) {
  const saved = { ...process.env }
  for (const key of ['HOOK_UNITS_HOME', 'HOOK_UNITS_USER_HOME']) {
    if (env[key] === undefined) delete process.env[key]
    else process.env[key] = env[key]
  }
  t.after(() => {
    for (const key of ['HOOK_UNITS_HOME', 'HOOK_UNITS_USER_HOME']) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  })
}

test('userHome honours HOOK_UNITS_USER_HOME at call time', (t) => {
  assert.equal(userHome(), os.homedir())
  withEnv(t, { HOOK_UNITS_USER_HOME: path.join(os.tmpdir(), 'hu-user') })
  assert.equal(userHome(), path.join(os.tmpdir(), 'hu-user'))
})

test('hookUnitsHome defaults to <userHome>/.hook-units', (t) => {
  withEnv(t, {})
  assert.equal(hookUnitsHome(), path.join(os.homedir(), '.hook-units'))
})

test('hookUnitsHome honours HOOK_UNITS_HOME and empty values fall back', (t) => {
  withEnv(t, { HOOK_UNITS_HOME: path.join(os.tmpdir(), 'hu-home'), HOOK_UNITS_USER_HOME: path.join(os.tmpdir(), 'hu-user') })
  assert.equal(hookUnitsHome(), path.join(os.tmpdir(), 'hu-home'))
  assert.equal(userHome(), path.join(os.tmpdir(), 'hu-user'))
  // An empty override is not an override.
  process.env.HOOK_UNITS_HOME = ''
  assert.equal(hookUnitsHome(), path.join(path.join(os.tmpdir(), 'hu-user'), '.hook-units'))
})

test('repoRoot and cliPath derive from the module location', (t) => {
  const root = repoRoot()
  // The checkout may sit under any directory name (a clone, a worktree); the
  // package manifest under the derived root is the anchor.
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
  assert.equal(pkg.name, 'hook-units')
  assert.equal(cliPath(), path.join(root, 'bin', 'cli.js'))
  assert.equal(path.isAbsolute(cliPath()), true)
})

test('loadConfig returns the default shape when the file is missing', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hook-units-cfg-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  withEnv(t, { HOOK_UNITS_HOME: dir })
  assert.deepEqual(loadConfig(), { version: 1, anchors: {}, hosts: [] })
})

test('loadConfig reads anchors and hosts when present', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hook-units-cfg-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ version: 1, anchors: { au: 'X:/a' }, hosts: ['one-host'] }))
  withEnv(t, { HOOK_UNITS_HOME: dir })
  assert.deepEqual(loadConfig(), { version: 1, anchors: { au: 'X:/a' }, hosts: ['one-host'] })
})

test('loadConfig throws a clear error on unparsable JSON', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hook-units-cfg-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(path.join(dir, 'config.json'), '{ not json')
  withEnv(t, { HOOK_UNITS_HOME: dir })
  assert.throws(() => loadConfig(), /not valid JSON/)
})

test('loadConfig refuses a version other than 1', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hook-units-cfg-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ version: 2 }))
  withEnv(t, { HOOK_UNITS_HOME: dir })
  assert.throws(() => loadConfig(), /version/)
})

test('loadConfig refuses a config without a version', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hook-units-cfg-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(path.join(dir, 'config.json'), '{}')
  withEnv(t, { HOOK_UNITS_HOME: dir })
  assert.throws(() => loadConfig(), /version/)
})

test('renderPath replaces {home} and {project}', () => {
  const out = renderPath('{home}/.x/config.json', { home: 'H:/ome' })
  assert.equal(out, 'H:/ome/.x/config.json')
  assert.equal(renderPath('{project}/.x/hooks.json', { home: 'H:/ome', project: 'P:/roj' }), 'P:/roj/.x/hooks.json')
  assert.equal(renderPath('{home}/{project}/x.json', { home: 'H', project: 'P' }), 'H/P/x.json')
})

test('renderPath throws when {project} has no project directory', () => {
  assert.throws(() => renderPath('{project}/.x/hooks.json', { home: 'H' }), /project directory/)
  assert.throws(() => renderPath('{project}/.x/hooks.json', {}), /project directory/)
})

test('renderPath leaves unknown tokens untouched', () => {
  assert.equal(renderPath('{home}/{unknown}/x.json', { home: 'H' }), 'H/{unknown}/x.json')
})
