// lib/carrier.js: pointer resolution, canonical detection, BOM handling, the
// race guard, atomic writes that leave no temp files, and non-canonical
// detection for CRLF files.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { pointerGet, pointerSet, readCarrier, serializeDoc, writeCarrier, atomicWriteFile } from '../lib/carrier.js'
import { tempHome } from './helpers/temp-home.mjs'

// A synthetic profile: host-specific data, but only carrier categories matter
// here; the file lands under the temporary user home via {home}.
function carrierProfile(overrides = {}) {
  return {
    host: 'carrier-test-host',
    config: {
      carriers: {
        user: {
          path: '{home}/hosts/carrier-test.json',
          hooksPointer: '/hooks',
          envelope: 'cowritten',
          ...overrides,
        },
      },
    },
  }
}

function readHome(t) {
  const { userHome } = tempHome(t, 'carrier')
  return userHome
}

const CANONICAL_DOC = { hooks: { enabled: true, events: { SessionStart: [{ hooks: [{ command: 'x' }] }] } } }

test('pointerGet resolves nested pointers; the empty pointer is the whole document', () => {
  const doc = { a: { b: { c: 7 } }, list: ['x', 'y'] }
  assert.equal(pointerGet(doc, '/a/b/c'), 7)
  assert.deepEqual(pointerGet(doc, '/list/1'), 'y')
  assert.deepEqual(pointerGet(doc, ''), doc)
  assert.equal(pointerGet(doc, '/a/missing/deep'), undefined)
})

test('pointerGet unescapes ~1 and ~0', () => {
  assert.equal(pointerGet({ 'a/b': { 'c~d': 1 } }, '/a~1b/c~0d'), 1)
})

test('pointerSet creates intermediate objects and returns the document', () => {
  const doc = {}
  const out = pointerSet(doc, '/hooks/events/X', [])
  assert.equal(out, doc)
  assert.deepEqual(doc.hooks.events.X, [])
  assert.throws(() => pointerSet({ hooks: 'not-an-object' }, '/hooks/events/X', []), /non-object/)
})

test('readCarrier on a missing file reports exists false and creates nothing', (t) => {
  const userHomeDir = readHome(t)
  const read = readCarrier(carrierProfile(), 'user', { home: userHomeDir })
  assert.equal(read.exists, false)
  assert.equal(read.doc, null)
  assert.equal(read.canonical, true)
  assert.equal(read.hooks, undefined)
})

test('readCarrier throws a clear error for a profile without that scope', (t) => {
  const userHomeDir = readHome(t)
  assert.throws(() => readCarrier(carrierProfile(), 'project', { home: userHomeDir }), /project-scope carrier/)
})

test('canonical detection: a canonical file is canonical, others are not', (t) => {
  const userHomeDir = readHome(t)
  const file = path.join(userHomeDir, 'hosts', 'carrier-test.json')
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, serializeDoc(CANONICAL_DOC))
  assert.equal(readCarrier(carrierProfile(), 'user', { home: userHomeDir }).canonical, true)

  writeFileSync(file, JSON.stringify(CANONICAL_DOC)) // compact, no trailing newline
  assert.equal(readCarrier(carrierProfile(), 'user', { home: userHomeDir }).canonical, false)

  // CRLF line endings are not canonical either.
  writeFileSync(file, serializeDoc(CANONICAL_DOC).replaceAll('\n', '\r\n'))
  const read = readCarrier(carrierProfile(), 'user', { home: userHomeDir })
  assert.equal(read.canonical, false)
})

test('BOM handling: recorded on read, canonical compared on the stripped body', (t) => {
  const userHomeDir = readHome(t)
  const file = path.join(userHomeDir, 'hosts', 'carrier-test.json')
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, '\uFEFF' + serializeDoc(CANONICAL_DOC))
  const read = readCarrier(carrierProfile(), 'user', { home: userHomeDir })
  assert.equal(read.hadBom, true)
  assert.equal(read.canonical, true)
  assert.equal(read.hooks.enabled, true)
})

test('a UTF-16 file is rejected with a clear message, never guessed', (t) => {
  const userHomeDir = readHome(t)
  const file = path.join(userHomeDir, 'hosts', 'carrier-test.json')
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, Buffer.from('{}', 'utf16le'))
  assert.throws(() => readCarrier(carrierProfile(), 'user', { home: userHomeDir }), /not valid JSON/)
})

test('race guard: a change between read and write writes nothing', (t) => {
  const userHomeDir = readHome(t)
  const file = path.join(userHomeDir, 'hosts', 'carrier-test.json')
  mkdirSync(path.dirname(file), { recursive: true })
  const before = serializeDoc(CANONICAL_DOC)
  writeFileSync(file, before)
  const read = readCarrier(carrierProfile(), 'user', { home: userHomeDir })

  const foreignEdit = serializeDoc({ hooks: CANONICAL_DOC.hooks, foreign: { added: true } })
  writeFileSync(file, foreignEdit)

  const nextDoc = { ...read.doc, hooks: { ...read.doc.hooks, events: { ...read.doc.hooks.events, Stop: [{ hooks: [] }] } } }
  const write = writeCarrier(read, nextDoc)
  assert.equal(write.race, true)
  assert.equal(readFileSync(file, 'utf8'), foreignEdit)
})

test('race guard: a file that disappears between read and write is a race', (t) => {
  const userHomeDir = readHome(t)
  const file = path.join(userHomeDir, 'hosts', 'carrier-test.json')
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, serializeDoc(CANONICAL_DOC))
  const read = readCarrier(carrierProfile(), 'user', { home: userHomeDir })
  rmSync(file)
  const write = writeCarrier(read, read.doc)
  assert.equal(write.race, true)
  assert.equal(existsSync(file), false)
})

test('a successful write replaces the content and reports normalization', (t) => {
  const userHomeDir = readHome(t)
  const file = path.join(userHomeDir, 'hosts', 'carrier-test.json')
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, '{"hooks":{}}\n') // valid JSON, not canonical
  const read = readCarrier(carrierProfile(), 'user', { home: userHomeDir })
  const next = { hooks: {}, extra: { kept: true } }
  const write = writeCarrier(read, next)
  assert.equal(write.race, false)
  assert.equal(write.normalized, true)
  assert.equal(readFileSync(file, 'utf8'), serializeDoc(next))

  // Writing an already canonical carrier reports no normalization.
  const read2 = readCarrier(carrierProfile(), 'user', { home: userHomeDir })
  const write2 = writeCarrier(read2, next)
  assert.equal(write2.normalized, false)
})

test('a missing file may be created by a write (no race)', (t) => {
  const userHomeDir = readHome(t)
  const read = readCarrier(carrierProfile(), 'user', { home: userHomeDir })
  const write = writeCarrier(read, { hooks: {} })
  assert.equal(write.race, false)
  assert.equal(readFileSync(read.path, 'utf8'), '{\n  "hooks": {}\n}\n')
})

test('atomic write leaves no temp files behind, even on failure', (t) => {
  const userHomeDir = readHome(t)
  const file = path.join(userHomeDir, 'hosts', 'atomic.json')
  mkdirSync(path.dirname(file), { recursive: true })
  atomicWriteFile(file, 'one\n')
  assert.equal(readFileSync(file, 'utf8'), 'one\n')
  const files = readdirSync(path.dirname(file)).filter((f) => f.includes('tmp'))
  assert.deepEqual(files, [])

  // A failed rename (the target path is a directory) must not leave a temp
  // file behind.
  const blocked = path.join(userHomeDir, 'hosts', 'blocked.json')
  mkdirSync(blocked, { recursive: true })
  assert.throws(() => atomicWriteFile(blocked, 'x'))
  const leftovers = readdirSync(path.dirname(blocked)).filter((f) => f.includes('tmp'))
  assert.deepEqual(leftovers, [])
})

test('an EPERM rename (Windows scanner lock) is retried once and then succeeds', (t) => {
  const userHomeDir = readHome(t)
  const file = path.join(userHomeDir, 'hosts', 'retry-once.json')
  mkdirSync(path.dirname(file), { recursive: true })
  const attempts = []
  const fakeRename = (from, to) => {
    attempts.push(to)
    if (attempts.length === 1) {
      const error = new Error('EPERM: operation not permitted, rename')
      error.code = 'EPERM'
      throw error
    }
    renameSync(from, to)
  }
  const sleeps = []
  atomicWriteFile(file, 'one\n', { rename: fakeRename, sleep: (ms) => sleeps.push(ms) })
  assert.equal(readFileSync(file, 'utf8'), 'one\n')
  assert.equal(attempts.length, 2, 'the second rename went through')
  assert.deepEqual(sleeps, [25], 'one short backoff after the first EPERM')
})

test('a rename that keeps failing gives up bounded, removes the temp file and surfaces the error', (t) => {
  const userHomeDir = readHome(t)
  const file = path.join(userHomeDir, 'hosts', 'retry-forever.json')
  mkdirSync(path.dirname(file), { recursive: true })
  let attempts = 0
  const fakeRename = () => {
    attempts++
    const error = new Error('EBUSY: resource busy or locked, rename')
    error.code = 'EBUSY'
    throw error
  }
  assert.throws(() => atomicWriteFile(file, 'x\n', { rename: fakeRename, sleep: () => {} }), /EBUSY/)
  assert.equal(attempts, 10, 'the retry loop is bounded at ten attempts')
  assert.equal(existsSync(file), false, 'nothing was written')
  const leftovers = readdirSync(path.dirname(file)).filter((f) => f.includes('hook-units-tmp'))
  assert.deepEqual(leftovers, [], 'the temp file was removed on giving up')
})

test('a non-retryable rename failure surfaces immediately without retries', (t) => {
  const userHomeDir = readHome(t)
  const file = path.join(userHomeDir, 'hosts', 'hard-fail.json')
  mkdirSync(path.dirname(file), { recursive: true })
  let attempts = 0
  const fakeRename = () => {
    attempts++
    const error = new Error('ENOENT: no such file or directory, rename')
    error.code = 'ENOENT'
    throw error
  }
  assert.throws(() => atomicWriteFile(file, 'x\n', { rename: fakeRename, sleep: () => {} }), /ENOENT/)
  assert.equal(attempts, 1, 'no backoff for errors that waiting cannot fix')
  assert.deepEqual(readdirSync(path.dirname(file)).filter((f) => f.includes('hook-units-tmp')), [])
})
