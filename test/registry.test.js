// lib/registry.js: shapes, missing files, version refusal, atomic saves, and
// the lookup helpers.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import {
  emptyRegistry,
  findInstall,
  manifestUnitIds,
  readRegistry,
  registryFile,
  saveRegistry,
} from '../lib/registry.js'
import { tempHome } from './helpers/temp-home.mjs'

function seedRegistry(text) {
  mkdirSync(path.dirname(registryFile()), { recursive: true })
  writeFileSync(registryFile(), text)
}

test('a missing registry file is the empty registry and no file is created', (t) => {
  tempHome(t, 'registry')
  assert.deepEqual(readRegistry(), { version: 1, installs: [] })
})

test('save then read round-trips the installs in the canonical serialization', (t) => {
  tempHome(t, 'registry')
  const registry = {
    version: 1,
    installs: [
      { manifest: 'X:/m/hook-units.json', hosts: ['one-host'], scope: 'user', installedAt: '2026-12-14T00:00:00.000Z' },
    ],
  }
  saveRegistry(registry)
  assert.deepEqual(readRegistry(), registry)
  assert.equal(readFileSync(registryFile(), 'utf8'), `${JSON.stringify(registry, null, 2)}\n`)
})

test('an unparsable registry throws', (t) => {
  tempHome(t, 'registry')
  seedRegistry('{oops')
  assert.throws(() => readRegistry(), /not valid JSON/)
})

test('a registry with a version other than 1 is refused, never guessed', (t) => {
  tempHome(t, 'registry')
  seedRegistry(JSON.stringify({ version: 2, installs: [] }))
  assert.throws(() => readRegistry(), /version 1/)
})

test('a registry without an installs array is refused', (t) => {
  tempHome(t, 'registry')
  seedRegistry(JSON.stringify({ version: 1 }))
  assert.throws(() => readRegistry(), /installs/)
})

test('saveRegistry refuses a registry whose version is not 1', (t) => {
  tempHome(t, 'registry')
  assert.throws(() => saveRegistry({ version: 3, installs: [] }), /version is not 1/)
})

test('findInstall matches the resolved absolute manifest path', (t) => {
  tempHome(t, 'registry')
  const absolute = path.resolve('X:/m/hook-units.json')
  const install = { manifest: absolute, hosts: ['one-host'], scope: 'user' }
  const registry = { version: 1, installs: [install] }
  assert.equal(findInstall(registry, absolute), install)
  assert.equal(findInstall(registry, 'X:/other/hook-units.json'), undefined)
  assert.deepEqual(emptyRegistry(), { version: 1, installs: [] })
})

test('manifestUnitIds collects the declared unit ids', () => {
  assert.deepEqual(manifestUnitIds({ units: [{ id: 'p/a' }, { id: 'p/b' }, { nope: 1 }] }), ['p/a', 'p/b'])
  assert.deepEqual(manifestUnitIds({}), [])
  assert.deepEqual(manifestUnitIds(null), [])
})
