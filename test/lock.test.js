// lib/lock.js: the per-home write lock. Timing is injected (a fake clock and a
// recording sleep) so no test waits real seconds; every test points
// HOOK_UNITS_HOME at a temporary directory via the shared helper, so the real
// home is never touched. A dead holder pid comes from a child process that has
// already exited.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { isLockBusyError, LockBusyError, withWriteLock } from '../lib/lock.js'
import { tempHome } from './helpers/temp-home.mjs'

// A holder pid that is guaranteed dead: spawnSync waits for the exit.
function deadPid() {
  return spawnSync(process.execPath, ['-e', ''], { encoding: 'utf8' }).pid
}

// A fake clock with an advance method, so an injected sleep can move time.
function fakeClock() {
  let now = Date.now()
  return { now: () => now, advance: (ms) => (now += ms) }
}

function seedLock(file, body, { mtime } = {}) {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, typeof body === 'string' ? body : `${JSON.stringify(body)}\n`)
  if (mtime != null) utimesSync(file, mtime, mtime)
}

test('acquire and release leaves no lock file; the record carries token, pid and at', (t) => {
  const { home } = tempHome(t, 'lock-basic')
  const file = path.join(home, 'write.lock')
  let inside = null
  const value = withWriteLock(() => {
    inside = {
      exists: existsSync(file),
      record: JSON.parse(readFileSync(file, 'utf8')),
      returned: 'value',
    }
    return 'returned'
  })
  assert.equal(value, 'returned')
  assert.equal(inside.exists, true)
  assert.deepEqual(Object.keys(inside.record).sort(), ['at', 'pid', 'token'])
  assert.equal(inside.record.pid, process.pid)
  assert.match(inside.record.at, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(existsSync(file), false, 'release removes the lock file')
})

test('a second holder waits for a fresh foreign lock that clears, then acquires', (t) => {
  const { home } = tempHome(t, 'lock-wait')
  const file = path.join(home, 'write.lock')
  seedLock(file, { token: 'first', pid: deadPid(), at: '2026-12-15T00:00:00.000Z' })
  const clock = fakeClock()
  let polls = 0
  const sleep = (ms) => {
    polls++
    if (polls === 2) rmSync(file) // the first holder releases between polls
    clock.advance(ms)
  }
  const value = withWriteLock(() => 'ran', {
    clock: clock.now,
    sleep,
    pollMs: 25,
    timeoutMs: 5000,
    staleMs: 30000,
  })
  assert.equal(value, 'ran')
  assert.ok(polls >= 2, 'the acquirer polled before the lock cleared')
  assert.equal(existsSync(file), false, 'our own release removes the lock afterwards')
})

test('a held lock that never clears ends in LockBusyError after the timeout (fake clock)', (t) => {
  const { home } = tempHome(t, 'lock-busy-empty')
  const file = path.join(home, 'write.lock')
  seedLock(file, '') // empty body: stale only by age, never immediately
  const clock = fakeClock()
  const sleeps = []
  let runs = 0
  assert.throws(
    () =>
      withWriteLock(() => runs++, {
        clock: clock.now,
        sleep: (ms) => {
          sleeps.push(ms)
          clock.advance(ms)
        },
        pollMs: 25,
        timeoutMs: 200,
        staleMs: 30000,
      }),
    (error) => {
      assert.ok(error instanceof LockBusyError)
      assert.equal(isLockBusyError(error), true)
      assert.equal(error.lockFile, file)
      assert.equal(error.holderPid, null, 'an empty lock has no holder pid to name')
      assert.match(error.message, /nothing was written/)
      assert.ok(error.message.includes(file), 'the message names the lock file')
      return true
    },
  )
  assert.equal(runs, 0, 'fn never ran')
  assert.deepEqual(sleeps, Array(8).fill(25), 'polled 200 ms in 25 ms steps, then gave up')
  assert.equal(existsSync(file), true, 'an unbreakable lock is never broken')
})

test('a stale lock with a dead pid is broken and no stale file remains', (t) => {
  const { home } = tempHome(t, 'lock-stale')
  const file = path.join(home, 'write.lock')
  const old = new Date(Date.now() - 60000)
  seedLock(file, { token: 'stale', pid: deadPid(), at: '2026-12-15T00:00:00.000Z' }, { mtime: old })
  const clock = fakeClock()
  const value = withWriteLock(() => 'ran', { clock: clock.now, sleep: () => clock.advance(25), staleMs: 30000 })
  assert.equal(value, 'ran')
  assert.equal(existsSync(file), false)
  assert.deepEqual(readdirSync(home).filter((f) => f.startsWith('write.lock.stale-')), [], 'the broken lock was swept')
})

test('a fresh lock with a live pid (this process) is not broken', (t) => {
  const { home } = tempHome(t, 'lock-live')
  const file = path.join(home, 'write.lock')
  seedLock(file, { token: 'live-holder', pid: process.pid, at: '2026-12-15T00:00:00.000Z' })
  const before = readFileSync(file, 'utf8')
  const clock = fakeClock()
  assert.throws(
    () => withWriteLock(() => {}, { clock: clock.now, sleep: (ms) => clock.advance(ms), pollMs: 25, timeoutMs: 150, staleMs: 30000 }),
    (error) => {
      assert.ok(isLockBusyError(error))
      assert.equal(error.holderPid, process.pid)
      return true
    },
  )
  assert.equal(readFileSync(file, 'utf8'), before, 'the live holder\'s lock is untouched')
})

test('a breaker that moved a faster breaker\'s brand-new lock puts it back', (t) => {
  const { home } = tempHome(t, 'lock-two-breakers')
  const file = path.join(home, 'write.lock')
  seedLock(file, { token: 'dead-holder', pid: deadPid(), at: '2026-12-15T00:00:00.000Z' }, { mtime: new Date(Date.now() - 60000) })
  const clock = fakeClock()
  let moves = 0
  const rename = (from, to) => {
    moves++
    // Between this breaker's inspect and its rename, a faster breaker swept
    // the dead lock and created its own live one: that is the file moved.
    rmSync(file)
    seedLock(file, { token: 'faster-breaker', pid: process.pid, at: new Date().toISOString() })
    renameSync(from, to)
  }
  let runs = 0
  assert.throws(
    () =>
      withWriteLock(() => runs++, {
        clock: clock.now,
        sleep: (ms) => clock.advance(ms),
        pollMs: 25,
        timeoutMs: 150,
        staleMs: 30000,
        rename,
      }),
    (error) => {
      assert.ok(isLockBusyError(error))
      assert.equal(error.holderPid, process.pid, 'the lock that was put back is named as the holder')
      return true
    },
  )
  assert.equal(runs, 0, 'fn never ran: the live lock protects its holder')
  assert.equal(moves, 1, 'the breaker moved once; the put-back is not another attempt to break')
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).token, 'faster-breaker', 'the live lock is back at the path, untouched')
  assert.deepEqual(readdirSync(home).filter((f) => f.startsWith('write.lock.stale-')), [], 'no stale file remains')
})

test('a moved lock whose path was taken again before the put-back is dropped, the newer lock stays', (t) => {
  const { home } = tempHome(t, 'lock-three-racers')
  const file = path.join(home, 'write.lock')
  seedLock(file, { token: 'dead-holder', pid: deadPid(), at: '2026-12-15T00:00:00.000Z' }, { mtime: new Date(Date.now() - 60000) })
  const clock = fakeClock()
  let moves = 0
  const rename = (from, to) => {
    moves++
    renameSync(from, to)
    // A third process creates a lock the moment the path is vacant.
    seedLock(file, { token: 'third-process', pid: process.pid, at: new Date().toISOString() })
  }
  let runs = 0
  assert.throws(
    () =>
      withWriteLock(() => runs++, {
        clock: clock.now,
        sleep: (ms) => clock.advance(ms),
        pollMs: 25,
        timeoutMs: 150,
        staleMs: 30000,
        rename,
      }),
    (error) => {
      assert.ok(isLockBusyError(error))
      assert.equal(error.holderPid, process.pid)
      return true
    },
  )
  assert.equal(runs, 0)
  assert.equal(moves, 1, 'nothing was put back over the newer lock')
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).token, 'third-process', 'the newer lock keeps the path')
  assert.deepEqual(readdirSync(home).filter((f) => f.startsWith('write.lock.stale-')), [], 'no stale file remains')
})

test('release never deletes a lock whose token is not ours', (t) => {
  const { home } = tempHome(t, 'lock-token')
  const file = path.join(home, 'write.lock')
  const clock = fakeClock()
  const boom = new Error('boom')
  assert.throws(
    () =>
      withWriteLock(() => {
        // The lock is ours at this point; a foreign writer replaces its
        // content before fn fails, and release must leave that lock alone.
        seedLock(file, { token: 'someone-else', pid: process.pid, at: '2026-12-15T00:00:00.000Z' })
        throw boom
      }, { clock: clock.now, sleep: (ms) => clock.advance(ms) }),
    (error) => error === boom,
  )
  assert.equal(existsSync(file), true)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).token, 'someone-else')
})

test('isLockBusyError rejects ordinary errors', () => {
  assert.equal(isLockBusyError(new Error('plain')), false)
  assert.equal(isLockBusyError(new LockBusyError('f', 1, 5)), true)
})
