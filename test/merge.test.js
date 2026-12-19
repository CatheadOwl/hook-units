// lib/merge.js: every row of the decision table as its own case, foreign
// preservation in grouped and flat layouts, duplicates, group creation and
// deletion rules, requiredFlags and fileEnvelope fill-in, receipt advance,
// conflicted reset, and byte identity of the foreign part.
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { deepEqual, liveIndex, mergeHooks, removeId } from '../lib/merge.js'

// --- synthetic profiles (only the layout and entry categories matter) -------

function groupedProfile() {
  return {
    host: 'test-host',
    events: { PreToolUse: { native: 'PreToolUse', target: 'tool' }, SessionStart: { native: 'SessionStart', target: 'source' } },
    config: {
      layout: { family: 'grouped', eventsKey: 'events', requiredFlags: { enabled: true }, fileEnvelope: null },
      entry: {
        exec: { form: 'argv', commandKey: 'command', argsKey: 'args' },
        timeout: { field: 'timeoutMs', unit: 'ms' },
      },
    },
  }
}

function flatProfile() {
  return {
    host: 'test-host',
    events: { PreToolUse: { native: 'PreToolUse', target: 'tool' } },
    config: {
      layout: {
        family: 'flat',
        eventsKey: null,
        requiredFlags: null,
        fileEnvelope: { required: { version: 1 }, allowed: [] },
      },
      entry: {
        exec: { form: 'argv', commandKey: 'command', argsKey: 'args' },
        timeout: { field: 'timeoutMs', unit: 'ms' },
      },
    },
  }
}

const serialize = (doc) => `${JSON.stringify(doc, null, 2)}\n`

function entry(id) {
  return { command: 'node', args: ['cli.js', 'exec', '--host', 'test-host', '--unit', id], timeoutMs: 12 }
}

function foreignEntry(command = 'foreign-tool.exe') {
  return { type: 'command', command, timeoutMs: 3 }
}

// A grouped hooks value with one foreign entry in its own group.
function groupedHooks() {
  return {
    enabled: true,
    events: {
      PreToolUse: [
        { matcher: 'Bash', hooks: [foreignEntry()] },
        { matcher: 'Edit|Write', hooks: [foreignEntry('other-tool.exe')] },
      ],
    },
  }
}

function desiredFor(id, { event = 'PreToolUse', matcher = 'Bash' } = {}) {
  return { [id]: { entry: entry(id), event, matcher } }
}

const receipt = (id, appliedEntry, extra = {}) => ({
  ids: { [id]: { applied: appliedEntry, managed: true, conflicted: false, ...extra } },
})

// --- decision table ---------------------------------------------------------

test('decision table: desired == live -> keep, receipt advances, conflicted resets', () => {
  const profile = groupedProfile()
  const id = 'p/one'
  const want = entry(id)
  const hooks = { enabled: true, events: { PreToolUse: [{ matcher: 'Bash', hooks: [want] }] } }
  const result = mergeHooks({ profile, hooks, desired: desiredFor(id), ids: receipt(id, entry(id), { conflicted: true }).ids })
  assert.deepEqual(result.conflicts, [])
  assert.deepEqual(result.decisions, [{ id, action: 'keep' }])
  assert.deepEqual(result.ids[id], { applied: want, managed: true, conflicted: false })
  assert.equal(result.changed, false)
})

test('decision table: live == base, != desired -> update writes the desired entry', () => {
  const profile = groupedProfile()
  const id = 'p/one'
  const base = entry(id)
  const wanted = { ...entry(id), timeoutMs: 500 }
  const hooks = { enabled: true, events: { PreToolUse: [{ matcher: 'Bash', hooks: [base] }] } }
  const result = mergeHooks({ profile, hooks, desired: { [id]: { entry: wanted, event: 'PreToolUse', matcher: 'Bash' } }, ids: receipt(id, base).ids })
  assert.deepEqual(result.decisions, [{ id, action: 'update' }])
  assert.deepEqual(result.hooks.events.PreToolUse[0].hooks[0], wanted)
  assert.deepEqual(result.ids[id], { applied: wanted, managed: true, conflicted: false })
  assert.equal(result.changed, true)
})

test('decision table: live equals neither -> edited conflict, live kept, conflicted set', () => {
  const profile = groupedProfile()
  const id = 'p/one'
  const live = { ...entry(id), timeoutMs: 42 }
  const hooks = { enabled: true, events: { PreToolUse: [{ matcher: 'Bash', hooks: [live] }] } }
  const result = mergeHooks({ profile, hooks, desired: desiredFor(id), ids: receipt(id, entry(id)).ids })
  assert.deepEqual(result.decisions, [])
  assert.equal(result.conflicts.length, 1)
  assert.equal(result.conflicts[0].id, id)
  assert.equal(result.conflicts[0].kind, 'edited')
  assert.match(result.conflicts[0].message, /changed outside this tool/)
  assert.deepEqual(result.hooks.events.PreToolUse[0].hooks[0], live)
  assert.deepEqual(result.ids[id], { applied: entry(id), managed: true, conflicted: true })
  assert.equal(result.changed, false)
})

test('decision table: desired, not live, base present -> update flagged recovery', () => {
  const profile = groupedProfile()
  const id = 'p/one'
  const hooks = { enabled: true, events: { PreToolUse: [{ matcher: 'Bash', hooks: [foreignEntry()] }] } }
  const result = mergeHooks({ profile, hooks, desired: desiredFor(id), ids: receipt(id, entry(id)).ids })
  assert.deepEqual(result.decisions, [{ id, action: 'update', recovery: true }])
  // Joins the existing group with the matching matcher, after the foreign entry.
  assert.deepEqual(result.hooks.events.PreToolUse[0].hooks, [foreignEntry(), entry(id)])
  assert.deepEqual(result.ids[id], { applied: entry(id), managed: true, conflicted: false })
})

test('decision table: desired, not live, no base -> add', () => {
  const profile = groupedProfile()
  const id = 'p/one'
  const result = mergeHooks({ profile, hooks: groupedHooks(), desired: desiredFor(id), ids: {} })
  assert.deepEqual(result.decisions, [{ id, action: 'add' }])
  // Joins the group with the matching matcher (the Bash group holds a foreign
  // entry, so ours is appended after it).
  assert.deepEqual(result.hooks.events.PreToolUse[0], { matcher: 'Bash', hooks: [foreignEntry(), entry(id)] })
  assert.deepEqual(result.ids[id], { applied: entry(id), managed: true, conflicted: false })
})

test('decision table: not desired, live == base -> remove, empty group and event key deleted', () => {
  const profile = groupedProfile()
  const id = 'p/one'
  const base = entry(id)
  const hooks = {
    enabled: true,
    events: {
      PreToolUse: [{ matcher: 'Bash', hooks: [foreignEntry()] }],
      Stop: [{ hooks: [base] }],
    },
  }
  const result = mergeHooks({ profile, hooks, desired: {}, ids: receipt(id, base).ids })
  assert.deepEqual(result.decisions, [{ id, action: 'remove' }])
  assert.deepEqual(result.hooks.events.PreToolUse, [{ matcher: 'Bash', hooks: [foreignEntry()] }])
  assert.equal(result.hooks.events.Stop, undefined) // emptied by our removal -> deleted
  assert.deepEqual(result.ids, {})
})

test('decision table: not desired, live != base -> edited conflict on removal, live kept', () => {
  const profile = groupedProfile()
  const id = 'p/one'
  const live = { ...entry(id), timeoutMs: 7 }
  const hooks = { enabled: true, events: { Stop: [{ hooks: [live] }] } }
  const result = mergeHooks({ profile, hooks, desired: {}, ids: receipt(id, entry(id)).ids })
  assert.deepEqual(result.decisions, [])
  assert.equal(result.conflicts[0].kind, 'edited')
  assert.deepEqual(result.hooks.events.Stop[0].hooks, [live])
  assert.deepEqual(result.ids[id], { applied: entry(id), managed: true, conflicted: true })
})

test('decision table: not desired, not live, base present -> nothing, receipt entry dropped', () => {
  const profile = groupedProfile()
  const id = 'p/one'
  const hooks = { enabled: true, events: { PreToolUse: [{ matcher: 'Bash', hooks: [foreignEntry()] }] } }
  const result = mergeHooks({ profile, hooks, desired: {}, ids: receipt(id, entry(id)).ids })
  assert.deepEqual(result.decisions, [{ id, action: 'nothing' }])
  assert.deepEqual(result.ids, {})
  assert.equal(result.changed, false)
})

test('decision table: nothing anywhere -> pristine, hooks untouched', () => {
  const profile = groupedProfile()
  const hooks = groupedHooks()
  const result = mergeHooks({ profile, hooks, desired: {}, ids: {} })
  assert.deepEqual(result.decisions, [])
  assert.deepEqual(result.conflicts, [])
  assert.deepEqual(result.ids, {})
  assert.equal(result.changed, false)
})

// --- duplicates -------------------------------------------------------------

test('two live entries resolving to the same id are a duplicate conflict; the id is not written', () => {
  const profile = groupedProfile()
  const id = 'p/one'
  const a = entry(id)
  const b = { ...entry(id), timeoutMs: 5 }
  const hooks = { enabled: true, events: { PreToolUse: [{ matcher: 'Bash', hooks: [a] }, { matcher: 'Edit', hooks: [b] }] } }
  const result = mergeHooks({ profile, hooks, desired: desiredFor(id), ids: receipt(id, a).ids })
  assert.equal(result.conflicts.length, 1)
  assert.equal(result.conflicts[0].id, id)
  assert.equal(result.conflicts[0].kind, 'duplicate')
  assert.deepEqual(result.hooks.events.PreToolUse[0].hooks, [a])
  assert.deepEqual(result.hooks.events.PreToolUse[1].hooks, [b])
  // The receipt entry survives untouched.
  assert.deepEqual(result.ids[id], { applied: a, managed: true, conflicted: false })
})

// --- group rules ------------------------------------------------------------

test('our entry creates a new group when no group has the same matcher', () => {
  const profile = groupedProfile()
  const id = 'p/one'
  const hooks = { enabled: true, events: { PreToolUse: [{ matcher: 'Bash', hooks: [foreignEntry()] }] } }
  const result = mergeHooks({ profile, hooks, desired: desiredFor(id, { matcher: 'Edit|Write' }), ids: {} })
  assert.deepEqual(result.hooks.events.PreToolUse, [
    { matcher: 'Bash', hooks: [foreignEntry()] },
    { matcher: 'Edit|Write', hooks: [entry(id)] },
  ])
})

test('a group without a matcher key matches a null desired matcher', () => {
  const profile = groupedProfile()
  const id = 'p/one'
  const hooks = { enabled: true, events: { SessionStart: [{ hooks: [foreignEntry('ctx.exe')] }] } }
  const result = mergeHooks({ profile, hooks, desired: desiredFor(id, { event: 'SessionStart', matcher: null }), ids: {} })
  assert.deepEqual(result.hooks.events.SessionStart[0].hooks, [foreignEntry('ctx.exe'), entry(id)])
  // No matcher key appears on the group we joined.
  assert.equal(Object.hasOwn(result.hooks.events.SessionStart[0], 'matcher'), false)
})

test('after a retraction a group with foreign-made extra keys stays even when empty', () => {
  const profile = groupedProfile()
  const id = 'p/one'
  const base = entry(id)
  const hooks = { enabled: true, events: { Stop: [{ hooks: [base], note: 'kept by hand' }] } }
  const result = mergeHooks({ profile, hooks, desired: {}, ids: receipt(id, base).ids })
  assert.deepEqual(result.decisions, [{ id, action: 'remove' }])
  // The group is empty but carries a foreign key: it stays, empty hooks and all.
  assert.deepEqual(result.hooks.events.Stop, [{ hooks: [], note: 'kept by hand' }])
})

test('a group with only our shape is deleted when its hooks empty out', () => {
  const profile = groupedProfile()
  const id = 'p/one'
  const base = entry(id)
  const hooks = { enabled: true, events: { Stop: [{ matcher: 'X', hooks: [base] }] } }
  const result = mergeHooks({ profile, hooks, desired: {}, ids: receipt(id, base).ids })
  assert.deepEqual(result.decisions, [{ id, action: 'remove' }])
  assert.equal(result.hooks.events.Stop, undefined)
})

test('an event key created on demand is deleted when a retraction empties it', () => {
  const profile = groupedProfile()
  const id = 'p/one'
  // SessionStart does not exist yet; the add creates the key.
  const add = mergeHooks({ profile, hooks: groupedHooks(), desired: desiredFor(id, { event: 'SessionStart', matcher: null }), ids: {} })
  assert.deepEqual(add.hooks.events.SessionStart, [{ hooks: [entry(id)] }])
  const remove = mergeHooks({ profile, hooks: add.hooks, desired: {}, ids: add.ids })
  assert.equal(remove.hooks.events.SessionStart, undefined)
  // Foreign groups elsewhere are untouched.
  assert.deepEqual(remove.hooks.events.PreToolUse, [
    { matcher: 'Bash', hooks: [foreignEntry()] },
    { matcher: 'Edit|Write', hooks: [foreignEntry('other-tool.exe')] },
  ])
})

// --- fill-ins ---------------------------------------------------------------

test('requiredFlags are filled on the hooks value and the events table is created on demand', () => {
  const profile = groupedProfile()
  const id = 'p/one'
  const result = mergeHooks({ profile, hooks: null, desired: desiredFor(id), ids: {} })
  assert.deepEqual(result.hooks, {
    enabled: true,
    events: { PreToolUse: [{ matcher: 'Bash', hooks: [entry(id)] }] },
  })
  assert.equal(result.changed, true)
})

test('fileEnvelope.required is filled at the document root (flat dedicated file)', () => {
  const profile = flatProfile()
  const id = 'p/one'
  const doc = {}
  const result = mergeHooks({ profile, hooks: undefined, desired: desiredFor(id, { matcher: 'Bash' }), ids: {}, doc })
  assert.deepEqual(doc, { version: 1 })
  assert.deepEqual(result.hooks.PreToolUse, [{ matcher: 'Bash', command: 'node', args: ['cli.js', 'exec', '--host', 'test-host', '--unit', id], timeoutMs: 12 }])
  // The filled entry carries its matcher; equality and receipt use the folded entry.
  assert.deepEqual(result.ids[id].applied, result.hooks.PreToolUse[0])
})

// --- flat layout ------------------------------------------------------------

test('flat layout: keep compares the matcher folded into the entry', () => {
  const profile = flatProfile()
  const id = 'p/one'
  const live = { matcher: 'Bash', ...entry(id) }
  const hooks = { PreToolUse: [foreignEntry('cli.exe'), live] }
  const result = mergeHooks({ profile, hooks, desired: desiredFor(id, { matcher: 'Bash' }), ids: {} })
  assert.deepEqual(result.decisions, [{ id, action: 'keep' }])
  assert.deepEqual(result.ids[id].applied, live)
})

test('flat layout: update replaces in place; foreign entries keep their own matcher', () => {
  const profile = flatProfile()
  const id = 'p/one'
  const base = { matcher: 'Bash', ...entry(id) }
  const wanted = { matcher: 'Bash', ...entry(id), timeoutMs: 500 }
  const hooks = { PreToolUse: [foreignEntry('cli.exe'), base] }
  const result = mergeHooks({ profile, hooks, desired: { [id]: { entry: { ...entry(id), timeoutMs: 500 }, event: 'PreToolUse', matcher: 'Bash' } }, ids: { [id]: { applied: base, managed: true, conflicted: false } } })
  assert.deepEqual(result.decisions, [{ id, action: 'update' }])
  assert.deepEqual(result.hooks.PreToolUse, [foreignEntry('cli.exe'), wanted])
})

test('flat layout: removal deletes the emptied event key', () => {
  const profile = flatProfile()
  const id = 'p/one'
  const live = { matcher: 'Bash', ...entry(id) }
  const hooks = { PreToolUse: [live], Stop: [{ hooks: [{ type: 'command', command: 'plain.exe' }] }] }
  const result = mergeHooks({ profile, hooks, desired: {}, ids: { [id]: { applied: live, managed: true, conflicted: false } } })
  assert.deepEqual(result.decisions, [{ id, action: 'remove' }])
  assert.equal(result.hooks.PreToolUse, undefined)
  // A foreign-only event key survives.
  assert.deepEqual(result.hooks.Stop, [{ hooks: [{ type: 'command', command: 'plain.exe' }] }])
})

// --- foreign preservation and byte identity ---------------------------------

test('foreign entries come out deep-equal, including their group and matcher', () => {
  const profile = groupedProfile()
  const id = 'p/one'
  const before = groupedHooks()
  const result = mergeHooks({ profile, hooks: before, desired: desiredFor(id), ids: {} })
  assert.deepEqual(result.hooks.events.PreToolUse[1], before.events.PreToolUse[1])
  assert.equal(result.hooks.enabled, true)
})

test('an update that only rewrites our entry leaves foreign bytes untouched', () => {
  const profile = groupedProfile()
  const id = 'p/one'
  const base = entry(id)
  const hooks = { enabled: true, events: { PreToolUse: [{ matcher: 'Bash', hooks: [foreignEntry()] }, { matcher: 'Edit', hooks: [{ ...base, timeoutMs: 1 }] }] } }
  const docBefore = { hooks }
  const beforeText = serialize(docBefore)
  const result = mergeHooks({ profile, hooks, desired: desiredFor(id, { matcher: 'Edit' }), ids: receipt(id, base).ids })
  const afterText = serialize({ hooks: result.hooks })
  // The foreign group's serialized lines are byte-identical (same substring).
  const foreignBefore = beforeText.slice(beforeText.indexOf('"Bash"'), beforeText.indexOf('"Edit"'))
  const foreignAfter = afterText.slice(afterText.indexOf('"Bash"'), afterText.indexOf('"Edit"'))
  assert.equal(foreignAfter, foreignBefore)
})

test('add then remove restores the original canonical bytes exactly', () => {
  const profile = groupedProfile()
  const id = 'p/one'
  const doc = { hooks: groupedHooks() }
  const original = serialize(doc)
  const add = mergeHooks({ profile, hooks: doc.hooks, desired: desiredFor(id), ids: {} })
  const afterAdd = serialize({ hooks: add.hooks })
  assert.notEqual(afterAdd, original)
  const remove = mergeHooks({ profile, hooks: add.hooks, desired: {}, ids: add.ids })
  const afterRemove = serialize({ hooks: remove.hooks })
  assert.equal(afterRemove, original)
})

test('equality ignores key order', () => {
  const a = { command: 'node', args: ['x', 'y'] }
  const b = { args: ['x', 'y'], command: 'node' }
  assert.equal(deepEqual(a, b), true)
  assert.equal(deepEqual({ a: 1, b: 2 }, { b: 2, a: 1 }), true)
  assert.equal(deepEqual({ a: 1 }, { a: 1, b: 2 }), false)
  assert.equal(deepEqual([1, 2], [2, 1]), false)
})

test('a non-object hooks value refuses the merge without touching anything', () => {
  const profile = groupedProfile()
  const result = mergeHooks({ profile, hooks: 'junk', desired: desiredFor('p/one'), ids: {} })
  assert.equal(result.refused, true)
  assert.deepEqual(result.decisions, [])
  assert.equal(result.conflicts[0].kind, 'edited')
  assert.deepEqual(result.hooks, 'junk')
})

test('removeId is exported for callers that need the mechanical removal only', () => {
  const profile = groupedProfile()
  const table = { PreToolUse: [{ matcher: 'Bash', hooks: [entry('p/a'), foreignEntry()] }] }
  removeId(profile, table, 'grouped', 'p/a')
  assert.deepEqual(table, { PreToolUse: [{ matcher: 'Bash', hooks: [foreignEntry()] }] })
})

// --- interpreter spelling (section 3: not part of equality) ------------------
// Another writer re-spelled the interpreter of our entry; the normalizer stands
// in for lib/interpreter.js and folds that spelling back to the rendered one.

const respelled = 'C:\\PROGRA~1\\nodejs\\node.exe'
const foldSpelling = (live) => (live.command === respelled ? { ...live, command: 'node' } : live)

test('interpreter spelling: liveIndex folds own entries only', () => {
  const profile = groupedProfile()
  const own = { ...entry('p/one'), command: respelled }
  const foreign = { ...foreignEntry(), command: respelled }
  const hooks = { enabled: true, events: { PreToolUse: [{ matcher: 'Bash', hooks: [own, foreign] }] } }
  const live = liveIndex(profile, hooks, foldSpelling)
  assert.equal(live.get('p/one')[0].entry.command, 'node')
  assert.equal(live.size, 1)
  // Without a normalizer the entry is read as it sits.
  assert.equal(liveIndex(profile, hooks).get('p/one')[0].entry.command, respelled)
})

test('interpreter spelling: desired == live modulo the interpreter -> keep, nothing written', () => {
  const profile = groupedProfile()
  const id = 'p/one'
  const live = { ...entry(id), command: respelled }
  const hooks = { enabled: true, events: { PreToolUse: [{ matcher: 'Bash', hooks: [live] }] } }
  const result = mergeHooks({ profile, hooks, desired: desiredFor(id), ids: receipt(id, entry(id)).ids, normalizeLive: foldSpelling })
  assert.deepEqual(result.conflicts, [])
  assert.deepEqual(result.decisions, [{ id, action: 'keep' }])
  // The receipt keeps the rendered spelling; the carrier keeps the other writer's.
  assert.deepEqual(result.ids[id], { applied: entry(id), managed: true, conflicted: false })
  assert.equal(result.changed, false)
  assert.deepEqual(result.hooks.events.PreToolUse[0].hooks[0], live)
})

test('interpreter spelling: live == base modulo the interpreter, desired moved -> update', () => {
  const profile = groupedProfile()
  const id = 'p/one'
  const base = entry(id)
  const wanted = { ...entry(id), timeoutMs: 500 }
  const live = { ...base, command: respelled }
  const hooks = { enabled: true, events: { PreToolUse: [{ matcher: 'Bash', hooks: [live] }] } }
  const result = mergeHooks({ profile, hooks, desired: { [id]: { entry: wanted, event: 'PreToolUse', matcher: 'Bash' } }, ids: receipt(id, base).ids, normalizeLive: foldSpelling })
  assert.deepEqual(result.decisions, [{ id, action: 'update' }])
  assert.deepEqual(result.hooks.events.PreToolUse[0].hooks[0], wanted)
  assert.deepEqual(result.ids[id], { applied: wanted, managed: true, conflicted: false })
})

test('interpreter spelling: not desired, live == base modulo the interpreter -> remove', () => {
  const profile = groupedProfile()
  const id = 'p/one'
  const base = entry(id)
  const live = { ...base, command: respelled }
  const hooks = { enabled: true, events: { PreToolUse: [{ matcher: 'Bash', hooks: [live, foreignEntry()] }] } }
  const result = mergeHooks({ profile, hooks, desired: {}, ids: receipt(id, base).ids, normalizeLive: foldSpelling })
  assert.deepEqual(result.conflicts, [])
  assert.deepEqual(result.decisions, [{ id, action: 'remove' }])
  assert.deepEqual(result.hooks.events.PreToolUse[0].hooks, [foreignEntry()])
})

test('interpreter spelling: an edit next to the re-spelling is still an edited conflict', () => {
  const profile = groupedProfile()
  const id = 'p/one'
  const live = { ...entry(id), command: respelled, timeoutMs: 42 }
  const hooks = { enabled: true, events: { PreToolUse: [{ matcher: 'Bash', hooks: [live] }] } }
  const result = mergeHooks({ profile, hooks, desired: desiredFor(id), ids: receipt(id, entry(id)).ids, normalizeLive: foldSpelling })
  assert.deepEqual(result.decisions, [])
  assert.equal(result.conflicts[0].kind, 'edited')
  assert.deepEqual(result.hooks.events.PreToolUse[0].hooks[0], live)
  assert.deepEqual(result.ids[id], { applied: entry(id), managed: true, conflicted: true })
})

test('interpreter spelling: without a normalizer the comparison stays structural', () => {
  const profile = groupedProfile()
  const id = 'p/one'
  const live = { ...entry(id), command: respelled }
  const hooks = { enabled: true, events: { PreToolUse: [{ matcher: 'Bash', hooks: [live] }] } }
  const result = mergeHooks({ profile, hooks, desired: desiredFor(id), ids: receipt(id, entry(id)).ids })
  assert.equal(result.conflicts[0].kind, 'edited')
})

test('interpreter spelling: not desired, base has another spelling of the same executable -> remove', () => {
  const profile = groupedProfile()
  const id = 'p/one'
  const base = { ...entry(id), command: respelled }
  const live = entry(id)
  const hooks = { enabled: true, events: { PreToolUse: [{ matcher: 'Bash', hooks: [live, foreignEntry()] }] } }
  const result = mergeHooks({ profile, hooks, desired: {}, ids: receipt(id, base).ids, normalizeLive: foldSpelling })
  assert.deepEqual(result.conflicts, [])
  assert.deepEqual(result.decisions, [{ id, action: 'remove' }])
  assert.deepEqual(result.hooks.events.PreToolUse[0].hooks, [foreignEntry()])
})

test('interpreter spelling: not desired, base points to a different executable -> edited conflict', () => {
  const profile = groupedProfile()
  const id = 'p/one'
  const otherCmd = '/opt/other/node'
  const base = { ...entry(id), command: otherCmd }
  const live = entry(id)
  const hooks = { enabled: true, events: { PreToolUse: [{ matcher: 'Bash', hooks: [live] }] } }
  const result = mergeHooks({ profile, hooks, desired: {}, ids: receipt(id, base).ids, normalizeLive: foldSpelling })
  assert.deepEqual(result.decisions, [])
  assert.equal(result.conflicts.length, 1)
  assert.equal(result.conflicts[0].kind, 'edited')
  assert.deepEqual(result.hooks.events.PreToolUse[0].hooks[0], live)
})
