import { test } from 'node:test'
import assert from 'node:assert/strict'

import { assertReport, makeErrorReport, validateReport } from '../lib/report.js'

function base() {
  return {
    schema: 'hook-units/list-report@1',
    operation: 'list',
    status: 'ok',
    manifests: [],
    requestedTargets: [],
    effectiveTargets: [],
    skippedTargets: [],
    verdicts: [],
    rows: [],
  }
}

test('report validation rejects a malformed row instead of treating it as empty', () => {
  const report = { ...base(), rows: [{ unit: 'demo/unit', host: 'zcode' }] }
  const errors = validateReport(report)
  assert.ok(errors.some((message) => message.includes('rows[0].scope')))
  assert.ok(errors.some((message) => message.includes('rows[0].desired')))
  assert.throws(() => assertReport(report), /report-invalid/)
})

test('protocol-error uses the same validated JSON error envelope', () => {
  const report = makeErrorReport('list', 'protocol-error', 'report-invalid: rows[0].live must be a boolean')
  assert.deepEqual(validateReport(report), [])
  assert.doesNotThrow(() => assertReport(report))
  assert.equal(report.schema, 'hook-units/error-report@1')
  assert.equal(report.status, 'error')
  assert.equal(report.error.code, 'protocol-error')
})

test('unknown report schema is a protocol error', () => {
  const report = { ...base(), schema: 'hook-units/future-report@9' }
  assert.ok(validateReport(report).some((message) => message.includes('unknown report schema')))
  assert.throws(() => assertReport(report), /report-invalid/)
})

test('operation reports require their operation-specific payloads', () => {
  const missingRows = { ...base() }
  delete missingRows.rows
  assert.ok(validateReport(missingRows).some((message) => message.startsWith('rows:')))

  const missingChanges = {
    ...base(),
    schema: 'hook-units/apply-report@1',
    operation: 'apply',
  }
  delete missingChanges.rows
  assert.ok(validateReport(missingChanges).some((message) => message.startsWith('changes:')))
  assert.ok(validateReport(missingChanges).some((message) => message.startsWith('conflicts:')))
})

test('error status and error envelope are mutually consistent', () => {
  const okWithError = { ...base(), error: { code: 'bad', message: 'bad' } }
  assert.ok(validateReport(okWithError).some((message) => message.includes('ok status must not include error')))

  const normalError = { ...base(), status: 'error' }
  assert.ok(validateReport(normalError).some((message) => message.includes('error status requires hook-units/error-report@1')))

  const errorAsOk = makeErrorReport('list', 'protocol-error', 'broken')
  errorAsOk.status = 'ok'
  assert.ok(validateReport(errorAsOk).some((message) => message.includes('requires error status')))
})
