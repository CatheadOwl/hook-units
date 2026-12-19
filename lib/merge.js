// The merge law v1 (docs/spec/registry-and-merge.md), as pure functions. Given
// the profile layout, the current hooks value of a carrier, the desired
// compiled entries and the receipt's ids, this decides per unit id what
// happens and produces the next hooks value, the decisions, the conflicts and
// the next receipt ids. Nothing here touches the filesystem.
//
// Identity is the invocation: an entry is ours exactly when parseOwnEntry (from
// lib/compile.js) resolves it to an id for this profile's host. Everything
// else is foreign and must come out deep-equal to what went in, including the
// group it sits in and its matcher.
//
// One intentional strictness beyond the letter of the decision table: "live"
// is compared as a full state (event key, matcher, entry), not the entry
// object alone. Otherwise a changed matcher or event would be decided "keep"
// (the entry object is unchanged) and the relocation would never land.
//
// One intentional lenience: the interpreter's spelling is not part of equality
// (section 3). Callers that can see the filesystem pass a normalizer to
// liveIndex and mergeHooks; it re-spells the interpreter of each own entry to
// the spelling this run renders when both name the same executable
// (lib/interpreter.js). Without one, comparison is structural as before.

import { parseOwnEntry } from "./compile.js";

// In the flat layout the matcher is written onto the entry itself, under the
// key every Claude-shaped host accepts (see the copilot profile's allowedKeys).
const FLAT_MATCHER_KEY = "matcher";

import { isPlainObject } from "./util.js";
export { isPlainObject };

// Deep equality of JSON values, ignoring object key order.
export function deepEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((item, i) => deepEqual(item, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
  }
  return false;
}

function normMatcher(matcher) {
  return matcher === undefined ? null : matcher;
}

// The events table of a carrier hangs at config.layout.eventsKey under the
// hooks value, or is the hooks value itself when eventsKey is null.
export function eventsTableOf(hooksValue, eventsKey) {
  if (eventsKey == null) return hooksValue;
  if (!isPlainObject(hooksValue)) return undefined;
  return hooksValue[eventsKey];
}

// Index the live entries owned by this tool: a map from parsed unit id to the
// occurrences found in the carrier ({ event, matcher, entry }). Used by the
// merge itself and by `list` state computation. `normalize`, when given,
// receives each own entry with its profile and supplies the entry the
// comparisons see.
export function liveIndex(profile, hooksValue, normalize = null) {
  const layout = profile.config?.layout ?? {};
  const family = layout.family === "flat" ? "flat" : "grouped";
  const table = eventsTableOf(hooksValue, layout.eventsKey ?? null);
  const byId = new Map();
  if (!isPlainObject(table)) return byId;
  const record = (id, event, matcher, entry) => {
    if (id == null) return;
    const list = byId.get(id) ?? [];
    list.push({ event, matcher: normMatcher(matcher), entry: normalize == null ? entry : normalize(entry, profile) });
    byId.set(id, list);
  };
  for (const [event, value] of Object.entries(table)) {
    if (!Array.isArray(value)) continue;
    if (family === "grouped") {
      for (const group of value) {
        if (!isPlainObject(group) || !Array.isArray(group.hooks)) continue;
        for (const entry of group.hooks) {
          record(parseOwnEntry(entry, profile), event, group.matcher, entry);
        }
      }
    } else {
      for (const entry of value) {
        record(parseOwnEntry(entry, profile), event, entry?.[FLAT_MATCHER_KEY], entry);
      }
    }
  }
  return byId;
}

// The native event key for a general event name, per the profile's events
// table (host-profile section 1). All current profiles map names to themselves.
function nativeEvent(profile, event) {
  return profile.events?.[event]?.native ?? event;
}

// Fold the desired matcher into the entry for flat layouts; grouped layouts
// carry the matcher on the group instead.
function writtenEntry(family, entry, matcher) {
  if (family !== "flat" || matcher == null) return { ...entry };
  return { [FLAT_MATCHER_KEY]: matcher, ...entry };
}

function isOurGroupShape(group) {
  return Object.keys(group).every((k) => k === "matcher" || k === "hooks");
}

// Run the merge for one carrier.
//
//   profile  - the host profile object
//   hooks    - the current value at the carrier's hooksPointer (may be undefined)
//   desired  - map id -> { entry, event, matcher } (compiled entries)
//   ids      - the receipt's ids map id -> { applied, managed, conflicted }
//   governed - optional Set of ids this run owns; live entries parsing to ids
//              outside it belong to another install and are never touched.
//              Defaults to every id visible here (desired, receipt, live).
//   doc      - optional whole carrier document; fileEnvelope.required is filled
//              at its root when missing.
//   normalizeLive - optional function (entry, profile) -> entry applied to each
//              own live entry before any comparison (the interpreter spelling
//              rule, lib/interpreter.js). The carrier itself is never changed
//              by it.
//
// Returns { hooks, decisions, conflicts, ids, changed, refused, reason }:
//   decisions: [{ id, action, recovery? }] with action one of
//     keep | update | add | remove | nothing (updates that are recoveries
//     carry recovery: true)
//   conflicts: [{ id, kind: edited | duplicate, message }]
//   ids:       the next receipt ids
//   changed:   whether the hooks value or the document envelope moved
//   refused:   true when the carrier cannot be merged safely (nothing written)
// Pure three-way decision classifier (Functional Core) shared by mergeHooks
// and listState. Callers supply already-normalized live occurrences, optional
// desiredState ({ event, matcher, entry }), optional normalized baseEntry, and
// whether the receipt carried an entry for this id (hadBase).
//
// Returns { kind, recovery?, desired? }:
//   duplicate       - more than one live entry resolved to this id
//   keep            - desired and liveState deep-equals desiredState
//   update          - desired and either live matches base or live is missing
//                     with a base present (recovery: true)
//   add             - desired, no live entry, no base
//   remove          - not desired, live matches base
//   edited-conflict - live differs from base (and from desired when desired)
//   nothing         - not desired, no live entry, receipt entry present
//   pristine        - not desired, no live entry, no receipt entry
export function classifyUnit({ occurrences = [], desiredState = null, baseEntry = undefined, hadBase = baseEntry !== undefined }) {
  if (occurrences.length > 1) {
    return { kind: "duplicate" };
  }
  const liveState = occurrences[0]
    ? { event: occurrences[0].event, matcher: occurrences[0].matcher, entry: occurrences[0].entry }
    : null;
  if (desiredState != null) {
    if (liveState != null && deepEqual(liveState, desiredState)) return { kind: "keep" };
    if (liveState != null && baseEntry !== undefined && deepEqual(liveState.entry, baseEntry)) {
      return { kind: "update", recovery: false };
    }
    if (liveState != null) return { kind: "edited-conflict", desired: true };
    if (baseEntry !== undefined) return { kind: "update", recovery: true };
    return { kind: "add" };
  }
  if (liveState != null) {
    if (baseEntry !== undefined && deepEqual(liveState.entry, baseEntry)) return { kind: "remove" };
    return { kind: "edited-conflict", desired: false };
  }
  if (hadBase) return { kind: "nothing" };
  return { kind: "pristine" };
}

export function mergeHooks({ profile, hooks, desired = {}, ids = {}, governed, doc = null, normalizeLive = null }) {
  const layout = profile.config?.layout ?? {};
  const family = layout.family === "flat" ? "flat" : "grouped";
  const eventsKey = layout.eventsKey ?? null;

  // Refuse a carrier whose hooks value cannot be merged without overwriting
  // foreign data; the caller reports this and writes nothing.
  const refuse = (reason) => ({
    hooks,
    decisions: [],
    conflicts: [{ id: "(carrier)", kind: "edited", message: reason }],
    ids: { ...ids },
    changed: false,
    refused: true,
    reason,
  });
  if (hooks != null && !isPlainObject(hooks)) {
    return refuse("the hooks value is not a JSON object; refusing to merge into it");
  }

  // Work on a structural copy so foreign parts keep key order and shape; the
  // canonical serialization then reproduces them byte-identically.
  const nextHooks = hooks == null ? {} : JSON.parse(JSON.stringify(hooks));
  if (eventsKey != null && nextHooks[eventsKey] !== undefined && !isPlainObject(nextHooks[eventsKey])) {
    return refuse(`the value at layout key "${eventsKey}" is not a JSON object; refusing to merge into it`);
  }
  const flags = layout.requiredFlags;
  if (isPlainObject(flags)) {
    for (const [key, value] of Object.entries(flags)) {
      if (nextHooks[key] === undefined) nextHooks[key] = JSON.parse(JSON.stringify(value));
    }
  }
  if (eventsKey != null && !isPlainObject(nextHooks[eventsKey])) {
    nextHooks[eventsKey] = {};
  }
  const table = eventsKey != null ? nextHooks[eventsKey] : nextHooks;

  // Refuse when a desired event key already holds something that is not an
  // array: writing there would destroy foreign data.
  for (const item of Object.values(desired)) {
    if (!isPlainObject(item) || typeof item.event !== "string") continue;
    const key = nativeEvent(profile, item.event);
    if (table[key] !== undefined && !Array.isArray(table[key])) {
      return refuse(`the value at event "${key}" is not an array; refusing to merge into it`);
    }
  }

  const docFilled = [];
  if (doc != null && isPlainObject(doc) && isPlainObject(layout.fileEnvelope?.required)) {
    for (const [key, value] of Object.entries(layout.fileEnvelope.required)) {
      if (doc[key] === undefined) {
        doc[key] = JSON.parse(JSON.stringify(value));
        docFilled.push(key);
      }
    }
  }

  const live = liveIndex(profile, hooks ?? undefined, normalizeLive);
  const liveIds = [...live.keys()];
  const governs =
    governed != null
      ? new Set([...governed, ...Object.keys(desired)])
      : new Set([...Object.keys(desired), ...Object.keys(ids), ...liveIds]);

  // Ids outside this run's governance keep their receipt entries untouched.
  const nextIds = {};
  for (const [id, entry] of Object.entries(ids)) {
    if (!governs.has(id)) nextIds[id] = entry;
  }

  const decisions = [];
  const conflicts = [];

  for (const id of [...governs].sort()) {
    const occurrences = live.get(id) ?? [];
    const want = desired[id];
    const hadBase = Object.hasOwn(ids, id);
    const rawBase = hadBase && isPlainObject(ids[id]) ? ids[id].applied : undefined;
    const baseEntry = rawBase !== undefined && normalizeLive != null ? normalizeLive(rawBase, profile) : rawBase;

    const hasDesired = isPlainObject(want) && isPlainObject(want.entry);
    const entry = hasDesired ? writtenEntry(family, want.entry, want.matcher) : null;
    const desiredState = hasDesired
      ? { event: nativeEvent(profile, want.event), matcher: normMatcher(want.matcher), entry }
      : null;

    const decision = classifyUnit({ occurrences, desiredState, baseEntry, hadBase });
    if (decision.kind === "duplicate") {
      conflicts.push({
        id,
        kind: "duplicate",
        message: `${occurrences.length} entries in the carrier resolve to this id; nothing was written for it`,
      });
      if (hadBase) nextIds[id] = { ...ids[id] };
    } else if (decision.kind === "keep") {
      decisions.push({ id, action: "keep" });
      nextIds[id] = { applied: entry, managed: true, conflicted: false };
    } else if (decision.kind === "update" && !decision.recovery) {
      writeDesired(profile, table, family, id, desiredState, entry);
      decisions.push({ id, action: "update" });
      nextIds[id] = { applied: entry, managed: true, conflicted: false };
    } else if (decision.kind === "update" && decision.recovery) {
      insertEntry(table, family, desiredState, entry);
      decisions.push({ id, action: "update", recovery: true });
      nextIds[id] = { applied: entry, managed: true, conflicted: false };
    } else if (decision.kind === "add") {
      insertEntry(table, family, desiredState, entry);
      decisions.push({ id, action: "add" });
      nextIds[id] = { applied: entry, managed: true, conflicted: false };
    } else if (decision.kind === "remove") {
      removeId(profile, table, family, id);
      decisions.push({ id, action: "remove" });
    } else if (decision.kind === "edited-conflict") {
      conflicts.push({
        id,
        kind: "edited",
        message: decision.desired
          ? "the live entry was changed outside this tool; the live entry is kept"
          : "the live entry was changed outside this tool and is no longer desired; the live entry is kept",
      });
      if (hadBase) nextIds[id] = { ...ids[id], managed: ids[id].managed ?? true, conflicted: true };
    } else if (decision.kind === "nothing") {
      // Nothing desired and nothing live: the receipt entry is dropped.
      decisions.push({ id, action: "nothing" });
    }
  }

  const hooksChanged = !deepEqual(hooks ?? null, nextHooks);
  return {
    hooks: nextHooks,
    decisions,
    conflicts,
    ids: nextIds,
    changed: hooksChanged || docFilled.length > 0,
    refused: false,
    reason: null,
  };
}

// Apply a write decision. An entry already sitting at the exact desired spot is
// replaced in place (no gratuitous reordering); anything else is removed and
// re-inserted at the desired location.
function writeDesired(profile, table, family, id, desiredState, entry) {
  const { event, matcher } = desiredState;
  const bucket = Array.isArray(table[event]) ? table[event] : null;
  if (bucket != null) {
    if (family === "grouped") {
      for (const group of bucket) {
        if (!isPlainObject(group) || !Array.isArray(group.hooks)) continue;
        if (normMatcher(group.matcher) !== matcher) continue;
        const at = group.hooks.findIndex((e) => parseOwnEntry(e, profile) === id);
        if (at >= 0) {
          group.hooks[at] = entry;
          removeElsewhere(profile, table, family, id, bucket, group, at);
          return;
        }
      }
    } else {
      const at = bucket.findIndex((e) => parseOwnEntry(e, profile) === id);
      if (at >= 0) {
        bucket[at] = entry;
        removeElsewhere(profile, table, family, id, bucket, null, at);
        return;
      }
    }
  }
  removeId(profile, table, family, id);
  insertEntry(table, family, desiredState, entry);
}

// After an in-place replacement, drop any other occurrence of the same id
// anywhere in the table (the kept position is excluded by bucket/index).
function removeElsewhere(profile, table, family, id, keepBucket, keepGroup, keepIndex) {
  for (const [event, value] of Object.entries(table)) {
    if (!Array.isArray(value)) continue;
    let removed = 0;
    if (family === "grouped") {
      for (let gi = value.length - 1; gi >= 0; gi--) {
        const group = value[gi];
        if (!isPlainObject(group) || !Array.isArray(group.hooks)) continue;
        const before = group.hooks.length;
        group.hooks = group.hooks.filter((entry, ei) => {
          if (parseOwnEntry(entry, profile) !== id) return true;
          if (value === keepBucket && group === keepGroup && ei === keepIndex) return true;
          return false;
        });
        removed += before - group.hooks.length;
        if (group.hooks.length === 0 && isOurGroupShape(group)) {
          value.splice(gi, 1);
        }
      }
    } else {
      const before = value.length;
      const kept = value.filter((entry, ei) => {
        if (parseOwnEntry(entry, profile) !== id) return true;
        if (value === keepBucket && ei === keepIndex) return true;
        return false;
      });
      removed += before - kept.length;
      table[event] = kept;
    }
    const after = table[event];
    if (removed > 0 && Array.isArray(after) && after.length === 0) {
      delete table[event];
    }
  }
}

// Remove every entry resolving to the id, honoring the group and event-key
// deletion rules: a group goes only when its hooks emptied AND its keys are a
// subset of matcher/hooks (any other key may be foreign-made and stays); an
// event key goes when our removal emptied its array.
export function removeId(profile, table, family, id) {
  for (const [event, value] of Object.entries(table)) {
    if (!Array.isArray(value)) continue;
    let removed = 0;
    if (family === "grouped") {
      for (let gi = value.length - 1; gi >= 0; gi--) {
        const group = value[gi];
        if (!isPlainObject(group) || !Array.isArray(group.hooks)) continue;
        const before = group.hooks.length;
        group.hooks = group.hooks.filter((entry) => parseOwnEntry(entry, profile) !== id);
        removed += before - group.hooks.length;
        if (group.hooks.length === 0 && isOurGroupShape(group)) {
          value.splice(gi, 1);
        }
      }
    } else {
      const before = value.length;
      table[event] = value.filter((entry) => parseOwnEntry(entry, profile) !== id);
      removed += before - table[event].length;
    }
    const after = table[event];
    if (removed > 0 && Array.isArray(after) && after.length === 0) {
      delete table[event];
    }
  }
}

// Join an existing group whose matcher equals ours, else create a new group
// { matcher, hooks: [entry] } (the matcher key is omitted when null). In the
// flat layout the matcher is folded into the entry instead. Missing event keys
// are created on demand.
function insertEntry(table, family, desiredState, entry) {
  const { event, matcher } = desiredState;
  let bucket = table[event];
  if (!Array.isArray(bucket)) {
    bucket = [];
    table[event] = bucket;
  }
  if (family === "grouped") {
    for (const group of bucket) {
      if (!isPlainObject(group) || !Array.isArray(group.hooks)) continue;
      if (normMatcher(group.matcher) !== matcher) continue;
      group.hooks.push(entry);
      return;
    }
    bucket.push(matcher == null ? { hooks: [entry] } : { matcher, hooks: [entry] });
  } else {
    bucket.push(writtenEntry(family, entry, matcher));
  }
}
