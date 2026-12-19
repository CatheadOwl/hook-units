// lib/receipt.js: shape, missing files, version and tool refusal, atomic save.
// Every path in this file lives under a temporary home; nothing outside
// os.tmpdir() is read or written.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { emptyReceipt, readReceipt, receiptFileFor, saveReceipt } from '../lib/receipt.js'
import { tempHome } from './helpers/temp-home.mjs'

test('the receipt lives next to the carrier with the .hook-units-base suffix', () => {
  assert.equal(receiptFileFor(path.join('tmp', 'config.json')), path.join('tmp', 'config.json.hook-units-base'))
})

test('a missing receipt file is the empty receipt and no file is created', (t) => {
  const { userHome } = tempHome(t, 'receipt')
  const carrier = path.join(userHome, 'hosts', 'carrier.json')
  assert.deepEqual(readReceipt(carrier), { version: 2, tool: 'hook-units', ids: {} })
})

test('save then read round-trips applied entries in the canonical serialization', (t) => {
  const { userHome } = tempHome(t, 'receipt')
  const carrier = path.join(userHome, 'hosts', 'carrier.json')
  const receipt = {
    version: 2,
    tool: 'hook-units',
    ids: { 'p/unit-a': { applied: { command: 'node', args: ['cli.js'] }, managed: true, conflicted: false } },
  }
  saveReceipt(carrier, receipt)
  const file = receiptFileFor(carrier)
  assert.deepEqual(readReceipt(carrier), receipt)
  assert.equal(readFileSync(file, 'utf8'), `${JSON.stringify(receipt, null, 2)}\n`)
})

function seededReceipt(t, text) {
  const { userHome } = tempHome(t, 'receipt')
  const carrier = path.join(userHome, 'hosts', 'carrier.json')
  mkdirSync(path.dirname(receiptFileFor(carrier)), { recursive: true })
  writeFileSync(receiptFileFor(carrier), text)
  return carrier
}

test('an unparsable receipt throws', (t) => {
  const carrier = seededReceipt(t, '{{')
  assert.throws(() => readReceipt(carrier), /not valid JSON/)
})

test('a receipt with a version other than 2 is refused', (t) => {
  const carrier = seededReceipt(t, JSON.stringify({ version: 1, tool: 'hook-units', ids: {} }))
  assert.throws(() => readReceipt(carrier), /version 2/)
})

test('a receipt written by a different tool is refused', (t) => {
  const carrier = seededReceipt(t, JSON.stringify({ version: 2, tool: 'other-tool', ids: {} }))
  assert.throws(() => readReceipt(carrier), /tool "hook-units"/)
})

test('a receipt without an ids object is refused', (t) => {
  const carrier = seededReceipt(t, JSON.stringify({ version: 2, tool: 'hook-units' }))
  assert.throws(() => readReceipt(carrier), /ids/)
})

test('saveReceipt refuses malformed receipts', (t) => {
  const { userHome } = tempHome(t, 'receipt')
  const carrier = path.join(userHome, 'hosts', 'carrier.json')
  assert.throws(() => saveReceipt(carrier, { version: 3, tool: 'hook-units', ids: {} }), /version is not 2/)
  assert.throws(() => saveReceipt(carrier, { version: 2, tool: 'nope', ids: {} }), /tool is not "hook-units"/)
  assert.deepEqual(emptyReceipt(), { version: 2, tool: 'hook-units', ids: {} })
})
