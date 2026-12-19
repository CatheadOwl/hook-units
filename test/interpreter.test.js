// lib/interpreter.js: interpreter spelling equivalence against the real
// filesystem, with an alternate spelling of the running node built through a
// directory junction on Windows and a symlink elsewhere (no privilege needed),
// plus the entry rewrite for both entry forms. Nothing here reaches a carrier.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { interpreterNormalizer, sameExecutable, withCanonicalInterpreter } from '../lib/interpreter.js'
import { compileUnit, parseOwnEntry } from '../lib/compile.js'
import { liveIndex } from '../lib/merge.js'
import { loadProfile } from '../lib/profile.js'
import { cliPath } from '../lib/paths.js'

// A temporary directory holding an alternate spelling of the running node
// (<link>/<node file name>) and, on demand, a different existing file.
function altSpelling(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'hook-units-interpreter-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const link = path.join(root, 'node-dir')
  symlinkSync(path.dirname(process.execPath), link, process.platform === 'win32' ? 'junction' : 'dir')
  return { root, link, node: path.join(link, path.basename(process.execPath)) }
}

// The bare file name of the running node and a PATH that resolves it there.
const bare = path.basename(process.execPath)
const nodeDir = { PATH: path.dirname(process.execPath), PATHEXT: '.COM;.EXE;.BAT;.CMD' }

test('sameExecutable: identity, case (win32 only), bare names, missing paths', (t) => {
  const { root } = altSpelling(t)
  assert.equal(sameExecutable(process.execPath, process.execPath), true)
  assert.equal(sameExecutable('C:/x/node.exe', 'C:/X/NODE.EXE', 'win32'), true)
  assert.equal(sameExecutable('/bin/node', '/Bin/node', 'linux'), false)
  // A bare name equals itself, and equals a path once the PATH it is given
  // resolves it to that file (win32: a name without an extension tries
  // PATHEXT). Nothing on the PATH, or another file there: not the same.
  assert.equal(sameExecutable('node', 'node'), true)
  assert.equal(sameExecutable(bare, process.execPath, process.platform, nodeDir), true)
  assert.equal(sameExecutable(process.execPath, bare, process.platform, nodeDir), true)
  assert.equal(sameExecutable('node', process.execPath, process.platform, nodeDir), true)
  assert.equal(sameExecutable(bare, process.execPath, process.platform, {}), false)
  const elsewhere = path.join(root, 'elsewhere')
  mkdirSync(elsewhere)
  writeFileSync(path.join(elsewhere, bare), 'not node')
  assert.equal(sameExecutable(bare, process.execPath, process.platform, { ...nodeDir, PATH: elsewhere }), false)
  // Missing paths are never the same file, whatever they look like.
  assert.equal(sameExecutable(path.join(root, 'nope-a.exe'), path.join(root, 'nope-b.exe')), false)
  assert.equal(sameExecutable('', process.execPath), false)
  assert.equal(sameExecutable(undefined, process.execPath), false)
})

test('sameExecutable: an alternate spelling of the real node is the same executable, another existing file is not', (t) => {
  const { root, node } = altSpelling(t)
  assert.notEqual(node, process.execPath)
  assert.equal(sameExecutable(node, process.execPath), true)
  assert.equal(sameExecutable(process.execPath, node), true)
  const other = path.join(root, 'other.txt')
  writeFileSync(other, 'not node')
  assert.equal(sameExecutable(other, process.execPath), false)
})

test('withCanonicalInterpreter: argv form re-spells a same-executable interpreter and leaves anything else alone', (t) => {
  const { root, node } = altSpelling(t)
  const profile = loadProfile('zcode')
  const args = [cliPath(), 'exec', '--host', 'zcode', '--unit', 'p/one']
  const respelled = { type: 'process', command: node, args, timeoutMs: 7000 }
  const folded = withCanonicalInterpreter(respelled, profile, process.execPath)
  assert.equal(folded.command, process.execPath)
  assert.deepEqual(folded.args, args)
  assert.equal(folded.timeoutMs, 7000)
  assert.equal(parseOwnEntry(folded, profile), 'p/one')
  // The original is not mutated.
  assert.equal(respelled.command, node)

  // Already the canonical spelling, another executable, no canonical: the
  // entry itself comes back.
  const canonical = { ...respelled, command: process.execPath }
  const other = path.join(root, 'other.txt')
  writeFileSync(other, 'not node')
  assert.equal(withCanonicalInterpreter(canonical, profile, process.execPath), canonical)
  assert.equal(withCanonicalInterpreter({ ...respelled, command: other }, profile, process.execPath).command, other)
  assert.equal(withCanonicalInterpreter(respelled, profile, undefined), respelled)
  assert.equal(withCanonicalInterpreter(respelled, profile, ''), respelled)
  // A bare name that resolves to nothing stays alone; one that the PATH it is
  // given resolves to the canonical executable is re-spelled.
  const bareEntry = { ...respelled, command: bare }
  assert.equal(withCanonicalInterpreter(bareEntry, profile, process.execPath, process.platform, {}), bareEntry)
  assert.equal(withCanonicalInterpreter(bareEntry, profile, process.execPath, process.platform, nodeDir).command, process.execPath)
  // An entry without a command is left alone rather than crashing.
  assert.deepEqual(withCanonicalInterpreter({ args, timeoutMs: 1 }, profile, process.execPath), { args, timeoutMs: 1 })
})

test('withCanonicalInterpreter: shell form re-renders the command with the spelling this run lands', (t) => {
  const { node } = altSpelling(t)
  const profile = loadProfile('codex')
  const unit = { id: 'p/one', event: 'PreToolUse', run: ['{node}', '{provider}/run.mjs'] }
  const landed = compileUnit(unit, 'p', profile, { nodePath: process.execPath, cliPath: cliPath(), scope: 'user' }).entry.command
  assert.equal(parseOwnEntry({ type: 'command', command: landed, timeout: 12 }, profile), 'p/one')
  // A live entry spelled the way an earlier version of this project landed
  // it on win32: the absolute interpreter in double quotes.
  const quoted = `"${node}"`
  const respelled = { type: 'command', command: landed.replace(/^(\S+) /, () => `${quoted} `), timeout: 12 }
  assert.notEqual(respelled.command, landed)
  const folded = withCanonicalInterpreter(respelled, profile, process.execPath)
  assert.notEqual(folded, respelled)
  assert.equal(parseOwnEntry(folded, profile), 'p/one')
  assert.equal(folded.command, landed)
  assert.equal(folded.timeout, 12)
  // Our own bare spelling (the cmd+powershell rule on win32) is the canonical
  // executable once the PATH says so.
  const ours = { type: 'command', command: landed.replace(/^(\S+) /, () => `${bare} `), timeout: 12 }
  assert.equal(withCanonicalInterpreter(ours, profile, process.execPath, process.platform, nodeDir).command, landed)
})

test('interpreterNormalizer: what liveIndex applies folds own entries only', (t) => {
  const { node } = altSpelling(t)
  const profile = loadProfile('zcode')
  const own = { type: 'process', command: node, args: [cliPath(), 'exec', '--host', 'zcode', '--unit', 'p/one'], timeoutMs: 7000 }
  const foreign = { type: 'process', command: node, args: ['x.mjs'] }
  const hooks = { enabled: true, events: { PostToolUse: [{ matcher: 'Write', hooks: [foreign, own] }] } }
  const live = liveIndex(profile, hooks, interpreterNormalizer(process.execPath))
  assert.equal(live.size, 1)
  assert.equal(live.get('p/one')[0].entry.command, process.execPath)
  // The carrier value itself is untouched.
  assert.equal(hooks.events.PostToolUse[0].hooks[1].command, node)
})
