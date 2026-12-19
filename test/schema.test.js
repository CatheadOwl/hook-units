// Schema conformance and parity. The hand-written validators are what runs in production;
// Ajv (a devDependency) is the independent referee: it proves the shipped schemas compile,
// that every profile and fixture manifest conforms, and that the hand-written manifest
// validator agrees with the schema on schema-expressible violations.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import Ajv2020 from 'ajv/dist/2020.js'

import { validateManifestShape } from '../lib/validate.js'
import { validateReport } from '../lib/report.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ajv = new Ajv2020({ allErrors: true, strict: false })
const readJson = (rel) => JSON.parse(readFileSync(path.join(root, rel), 'utf8'))
const manifestSchema = compile('schema/hook-units.schema.json')
const profileSchema = compile('schema/host-profile.schema.json')
const reportSchema = compile('schema/cli-report.schema.json')
const runtimeContextSchema = compile('schema/runtime-context.schema.json')

function compile(rel) {
  return ajv.compile(readJson(rel))
}

function* providerManifests() {
  const dir = path.join(root, 'test', 'fixtures', 'providers')
  if (!existsSync(dir)) return
  for (const provider of readdirSync(dir, { withFileTypes: true })) {
    if (!provider.isDirectory()) continue
    const file = path.join(dir, provider.name, 'hook-units.json')
    if (existsSync(file)) yield { name: provider.name, manifest: JSON.parse(readFileSync(file, 'utf8')) }
  }
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function mutationsOf(manifest) {
  const cases = []
  const m = (label, change) => {
    const next = clone(manifest)
    change(next)
    cases.push({ label, manifest: next })
  }
  m('formatVersion bumped', (x) => { x.formatVersion = 2 })
  m('unknown top-level key', (x) => { x.surprise = true })
  m('provider missing', (x) => { delete x.provider })
  m('units not an array', (x) => { x.units = {} })
  if (manifest.units.length > 0) {
    m('unit id missing', (x) => { delete x.units[0].id })
    m('unit event missing', (x) => { delete x.units[0].event })
    m('unit run missing', (x) => { delete x.units[0].run })
    m('unit run empty', (x) => { x.units[0].run = [] })
    m('unknown unit key', (x) => { x.units[0].surprise = 1 })
    m('match with neither form', (x) => { x.units[0].match = {} })
    m('match with both forms', (x) => { x.units[0].match = { tools: ['Edit'], pattern: 'Edit' } })
    m('timeoutMs zero', (x) => { x.units[0].timeoutMs = 0 })
    m('onError outside the enum', (x) => { x.units[0].onError = 'explode' })
    m('protocol outside the enum', (x) => { x.units[0].protocol = 'shell' })
    m('scope outside the enum', (x) => { x.units[0].scope = 'machine' })
    m('hosts empty', (x) => { x.units[0].hosts = [] })
    m('override with an unknown field', (x) => { x.units[0].overrides = { codex: { enabled: false } } })
    m('override by an unknown host shape', (x) => { x.units[0].overrides = { 'Bad Host': { timeoutMs: 5 } } })
    m('id without a slash', (x) => { x.units[0].id = 'nodename' })
    m('event in lower case', (x) => { x.units[0].event = 'preToolUse' })
    const v = (label, change) => {
      const next = clone(manifest)
      change(next)
      cases.push({ label, manifest: next, valid: true })
    }
    v('title added', (x) => { x.units[0].title = 'A title' })
    v('project scope', (x) => { x.units[0].scope = 'project' })
    v('hosts restricted', (x) => { x.units[0].hosts = ['zcode'] })
    v('override with a known field', (x) => { x.units[0].overrides = { codex: { timeoutMs: 5 } } })
  }
  return cases
}

test('the shipped schemas compile as draft 2020-12', () => {
  assert.equal(typeof manifestSchema, 'function')
  assert.equal(typeof profileSchema, 'function')
  assert.equal(typeof reportSchema, 'function')
  assert.equal(typeof runtimeContextSchema, 'function')
})

test('the RuntimeContext schema accepts the v1 SDK projection', () => {
  const context = {
    version: 1,
    home: { path: 'D:/hook-units' },
    profiles: { host: 'zcode', profileVersion: 1 },
    registry: { path: 'D:/hook-units/registry.json', version: 1 },
    filesystem: { mode: 'read-only' },
    lock: { path: 'D:/hook-units/write.lock', held: false },
    clock: { source: 'system' },
  }
  assert.equal(runtimeContextSchema(context), true, ajv.errorsText(runtimeContextSchema.errors))
  assert.equal(runtimeContextSchema({ version: 1 }), true)
  assert.equal(runtimeContextSchema({ version: 2 }), false)
})

test('the report schema and hand-written validator accept a complete report envelope', () => {
  const report = {
    schema: 'hook-units/apply-report@1',
    operation: 'apply',
    status: 'ok',
    manifests: ['/tmp/demo.json'],
    requestedTargets: [{ host: 'zcode', scope: 'user', project: null }],
    effectiveTargets: [{ host: 'zcode', scope: 'user', project: null }],
    skippedTargets: [{ host: 'codex', scope: 'user', project: null, reason: 'filtered' }],
    verdicts: [{ unit: 'demo/unit', host: 'zcode', level: 'info', code: 'trust-required', message: 'trust it' }],
    changes: [{ unit: 'demo/unit', host: 'zcode', scope: 'user', action: 'add' }],
    conflicts: [],
  }
  assert.equal(reportSchema(report), true, ajv.errorsText(reportSchema.errors))
  assert.deepEqual(validateReport(report), [])
})

test('report schema and hand-written validator reject missing row fields', () => {
  const report = {
    schema: 'hook-units/list-report@1',
    operation: 'list',
    status: 'ok',
    requestedTargets: [],
    effectiveTargets: [],
    skippedTargets: [],
    verdicts: [],
    rows: [{ unit: 'demo/unit', host: 'zcode', scope: 'user', desired: true }],
  }
  assert.equal(reportSchema(report), false)
  assert.ok(validateReport(report).some((message) => message.includes('rows[0].live')))
})

test('report schema rejects missing operation-specific members', () => {
  const report = {
    schema: 'hook-units/list-report@1',
    operation: 'list',
    status: 'ok',
    manifests: [],
    requestedTargets: [],
    effectiveTargets: [],
    skippedTargets: [],
    verdicts: [],
  }
  assert.equal(reportSchema(report), false)
  assert.ok(validateReport(report).some((message) => message.startsWith('rows:')))
})

test('every host profile conforms to the profile schema', () => {
  const dir = path.join(root, 'profiles')
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')) : []
  assert.ok(files.length >= 5, `expected at least five profiles, found ${files.length}`)
  for (const file of files) {
    const profile = readJson(path.join('profiles', file))
    assert.equal(profileSchema(profile), true, `${file}: ${ajv.errorsText(profileSchema.errors)}`)
  }
})

test('the runtime output cap is optional and well-typed', () => {
  const claude = readJson(path.join('profiles', 'claude-code.json'))
  assert.equal(claude.runtime.output.maxOutputBytes, undefined, 'claude-code declares no output cap')
  const withCap = clone(claude)
  withCap.runtime.output.maxOutputBytes = 32768
  assert.equal(profileSchema(withCap), true, ajv.errorsText(profileSchema.errors))
  const zcode = readJson(path.join('profiles', 'zcode.json'))
  assert.equal(zcode.runtime.output.maxOutputBytes, 32768, 'zcode pins the observed 32768-byte cap')
  const withoutCap = clone(zcode)
  delete withoutCap.runtime.output.maxOutputBytes
  assert.equal(profileSchema(withoutCap), true, ajv.errorsText(profileSchema.errors))
  const malformed = clone(zcode)
  malformed.runtime.output.maxOutputBytes = '32768'
  assert.equal(profileSchema(malformed), false)
})

test('v1 compatibility fields are schema-checked', () => {
  const manifest = {
    formatVersion: 1,
    provider: 'demo',
    units: [{
      id: 'demo/legacy',
      event: 'PreToolUse',
      run: ['node', 'provider.mjs'],
      requires: { blocking: true, cwd: 'known' },
      deprecated: {
        since: '1.2.0',
        removeAfter: '2.0.0',
        replacement: 'demo/current',
        message: 'migrate to the replacement unit',
      },
    }],
  }
  assert.equal(manifestSchema(manifest), true, ajv.errorsText(manifestSchema.errors))
  assert.deepEqual(validateManifestShape(manifest), [])
  const malformed = clone(manifest)
  malformed.units[0].requires.cwd = 'guess'
  assert.equal(manifestSchema(malformed), false)
  assert.ok(validateManifestShape(malformed).some((v) => v.code === 'schema-invalid'))
})

test('host profiles expose the v1 capability shape', () => {
  const zcode = readJson(path.join('profiles', 'zcode.json'))
  assert.deepEqual(zcode.capabilities.cwd, { source: 'envelope', required: true })
  assert.equal(zcode.capabilities.blocking.guarantee, 'guaranteed')
  const malformed = clone(zcode)
  malformed.capabilities.blocking.guarantee = 'maybe'
  assert.equal(profileSchema(malformed), false)
  const missing = clone(zcode)
  delete missing.capabilities
  assert.equal(profileSchema(missing), false)
})

test('every fixture manifest conforms to the manifest schema and passes the hand-written shape check', () => {
  let seen = 0
  for (const { name, manifest } of providerManifests()) {
    seen += 1
    assert.equal(manifestSchema(manifest), true, `${name}: ${ajv.errorsText(manifestSchema.errors)}`)
    const fatal = validateManifestShape(manifest).filter((v) => v.code === 'schema-invalid')
    assert.deepEqual(fatal, [], `${name}: hand-written validator rejected a conforming manifest`)
  }
  assert.ok(seen >= 5, `expected provider fixtures, found ${seen}`)
})

test('the example in the unit format spec is a valid manifest', () => {
  // Line-ending agnostic: a fresh checkout on Windows may carry CRLF.
  const spec = readFileSync(path.join(root, 'docs', 'spec', 'unit-format.md'), 'utf8')
  const block = spec.match(/```json\r?\n([\s\S]*?)```/)[1]
  const manifest = JSON.parse(block)
  assert.equal(manifestSchema(manifest), true, ajv.errorsText(manifestSchema.errors))
  assert.deepEqual(validateManifestShape(manifest), [])
})

test('hand-written validation agrees with the schema on schema-expressible violations', () => {
  let checked = 0
  for (const { name, manifest } of providerManifests()) {
    for (const { label, manifest: next, valid } of mutationsOf(manifest)) {
      const byAjv = manifestSchema(next) === true
      const byHand = validateManifestShape(next).filter((v) => v.code === 'schema-invalid').length === 0
      if (valid) {
        assert.equal(byAjv, true, `${name} / ${label}: schema rejects a valid mutation`)
        assert.equal(byHand, true, `${name} / ${label}: hand-written validator rejects a valid mutation`)
      } else {
        assert.equal(byAjv, false, `${name} / ${label}: schema accepts an invalid mutation`)
        assert.equal(byHand, false, `${name} / ${label}: hand-written validator accepts a schema violation`)
      }
      checked += 1
    }
  }
  assert.ok(checked >= 50, `expected at least fifty mutations, checked ${checked}`)
})
