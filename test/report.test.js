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
