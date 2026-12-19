// Profile data checks: every file under profiles/ loads, matches its file name,
// and satisfies the hand-written structural reading of host-profile.schema.json.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { loadProfile } from "../lib/profile.js";

const PROFILES_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "profiles");
const FILE_IDS = readdirSync(PROFILES_DIR)
  .filter((f) => f.endsWith(".json"))
  .map((f) => f.slice(0, -".json".length))
  .sort();

const SEGMENT = /^[a-z0-9][a-z0-9._-]*$/;
const EVENT = /^[A-Z][A-Za-z]+$/;

function structuralProblems(p, id) {
  const problems = [];
  const bad = (msg) => problems.push(`${id}: ${msg}`);
  if (p.profileVersion !== 1) bad("profileVersion must be 1");
  if (p.host !== id) bad(`host must equal the file name (${id})`);
  if (typeof p.name !== "string" || p.name.length === 0) bad("name must be a non-empty string");
  if (typeof p.host !== "string" || !SEGMENT.test(p.host)) bad("host must be a lowercase segment");

  if (typeof p.events !== "object" || p.events === null || Object.keys(p.events).length === 0) {
    bad("events must be a non-empty object");
  } else {
    const natives = new Set();
    for (const [name, entry] of Object.entries(p.events)) {
      if (!EVENT.test(name)) bad(`events key "${name}" is not an event name`);
      if (typeof entry !== "object" || entry === null) bad(`events["${name}"] must be an object`);
      else {
        for (const key of Object.keys(entry)) {
          if (!["native", "target", "note"].includes(key)) {
            bad(`events["${name}"] has unexpected key "${key}"`);
          }
        }
        if (typeof entry.native !== "string" || entry.native.length === 0) {
          bad(`events["${name}"] needs a native name`);
        } else if (natives.has(entry.native)) {
          bad(`duplicate native event name "${entry.native}"`);
        }
        natives.add(entry.native);
        if (!["tool", "prompt", "source", "response", "none"].includes(entry.target)) {
          bad(`events["${name}"].target is unknown`);
        }
      }
    }
  }

  if (typeof p.matcher !== "object" || p.matcher === null) bad("matcher must be an object");
  else {
    if (!["claude", "regex", "anchored-regex"].includes(p.matcher.kind)) bad("matcher.kind is unknown");
    if (!["general", "native"].includes(p.matcher.toolNames)) bad("matcher.toolNames is unknown");
    if (p.matcher.invalidRegex != null && !["never-matches", "skip-and-report", "literal-fallback"].includes(p.matcher.invalidRegex)) {
      bad("matcher.invalidRegex is unknown");
    }
  }

  if (p.tools != null) {
    if (typeof p.tools !== "object" || Array.isArray(p.tools)) bad("tools must be an object");
    else {
      for (const [from, to] of Object.entries(p.tools)) {
        if (typeof to !== "string" || to.length === 0) bad(`tools["${from}"] must be a non-empty string`);
      }
    }
  }

  if (p.capabilities != null) {
    if (typeof p.capabilities !== "object" || p.capabilities === null || Array.isArray(p.capabilities)) {
      bad("capabilities must be an object");
    } else {
      const blocking = p.capabilities.blocking;
      if (typeof blocking !== "object" || blocking === null || !["guaranteed", "best-effort", "unknown"].includes(blocking.guarantee)) {
        bad("capabilities.blocking must declare a known guarantee");
      } else if (!Array.isArray(blocking.events) || blocking.events.some((ev) => !EVENT.test(ev))) {
        bad("capabilities.blocking.events must be event names");
      }
      const cwd = p.capabilities.cwd;
      if (typeof cwd !== "object" || cwd === null || !["envelope", "native", "unknown"].includes(cwd.source) || typeof cwd.required !== "boolean") {
        bad("capabilities.cwd must declare source and required");
      }
    }
  }

  const c = p.config;
  if (typeof c !== "object" || c === null) {
    bad("config must be an object");
  } else {
    if (typeof c.carriers !== "object" || c.carriers === null) bad("config.carriers must be an object");
    else {
      for (const scope of Object.keys(c.carriers)) {
        if (!["user", "project"].includes(scope)) bad(`carrier "${scope}" is not a scope`);
        const carrier = c.carriers[scope];
        if (typeof carrier !== "object" || carrier === null) bad(`carrier "${scope}" must be an object`);
        else {
          if (typeof carrier.path !== "string" || carrier.path.length === 0) bad(`carrier "${scope}" needs a path`);
          if (typeof carrier.hooksPointer !== "string" || !carrier.hooksPointer.startsWith("/")) {
            bad(`carrier "${scope}" needs a JSON-pointer hooksPointer`);
          }
          if (!["cowritten", "dedicated"].includes(carrier.envelope)) bad(`carrier "${scope}" envelope is unknown`);
          if (carrier.admission != null && !["none", "trust"].includes(carrier.admission)) {
            bad(`carrier "${scope}" admission is unknown`);
          }
        }
      }
    }
    const layout = c.layout;
    if (typeof layout !== "object" || layout === null) bad("config.layout must be an object");
    else {
      if (!["grouped", "flat"].includes(layout.family)) bad("config.layout.family is unknown");
      if (layout.eventsKey != null && typeof layout.eventsKey !== "string") bad("layout.eventsKey must be a string or null");
      if (layout.requiredFlags != null && (typeof layout.requiredFlags !== "object" || Array.isArray(layout.requiredFlags))) {
        bad("layout.requiredFlags must be an object or null");
      }
      if (layout.fileEnvelope != null) {
        if (typeof layout.fileEnvelope !== "object") bad("layout.fileEnvelope must be an object or null");
        else {
          if (typeof layout.fileEnvelope.required !== "object" || layout.fileEnvelope.required === null) {
            bad("fileEnvelope.required must be an object");
          }
          if (!Array.isArray(layout.fileEnvelope.allowed)) bad("fileEnvelope.allowed must be an array");
        }
      }
    }
    const e = c.entry;
    if (typeof e !== "object" || e === null) bad("config.entry must be an object");
    else {
      if (e.type != null && (typeof e.type !== "object" || typeof e.type.field !== "string" || typeof e.type.value !== "string")) {
        bad("entry.type must be {field, value} or null");
      }
      if (typeof e.exec !== "object" || e.exec === null) bad("entry.exec must be an object");
      else {
        if (!["argv", "shell"].includes(e.exec.form)) bad("entry.exec.form is unknown");
        if (typeof e.exec.commandKey !== "string") bad("entry.exec.commandKey must be a string");
        if (e.exec.form === "argv" && typeof e.exec.argsKey !== "string") bad("argv form needs argsKey");
        if (e.exec.quoting != null) {
          const q = e.exec.quoting;
          if (typeof q !== "object") bad("exec.quoting must be an object");
          else {
            if (q.win32 != null && !["cmd", "powershell", "cmd+powershell"].includes(q.win32)) bad("exec.quoting.win32 is unknown");
            if (q.posix != null && q.posix !== "sh") bad("exec.quoting.posix is unknown");
          }
        }
      }
      if (typeof e.timeout !== "object" || e.timeout === null || typeof e.timeout.field !== "string" || !["ms", "s"].includes(e.timeout.unit)) {
        bad("entry.timeout must be {field, unit: ms|s}");
      }
      if (e.timeoutLimits != null) {
        const l = e.timeoutLimits;
        if (typeof l !== "object") bad("entry.timeoutLimits must be an object");
        else {
          if (l.defaultMs != null && (!Number.isInteger(l.defaultMs) || l.defaultMs < 1)) bad("timeoutLimits.defaultMs must be a positive integer");
          if (l.minMs != null && (!Number.isInteger(l.minMs) || l.minMs < 1)) bad("timeoutLimits.minMs must be a positive integer");
          if (l.maxMs != null && (!Number.isInteger(l.maxMs) || l.maxMs < 1)) bad("timeoutLimits.maxMs must be a positive integer");
          if (l.byEvent != null) {
            for (const [ev, lim] of Object.entries(l.byEvent)) {
              if (!EVENT.test(ev)) bad(`timeoutLimits.byEvent key "${ev}" is not an event name`);
              if (typeof lim !== "object" || lim === null) bad(`byEvent["${ev}"] must be an object`);
              else {
                if (lim.minMs != null && (!Number.isInteger(lim.minMs) || lim.minMs < 1)) bad(`byEvent["${ev}"].minMs is invalid`);
                if (lim.maxMs != null && (!Number.isInteger(lim.maxMs) || lim.maxMs < 1)) bad(`byEvent["${ev}"].maxMs is invalid`);
              }
            }
          }
        }
      }
      if (e.enable != null && (typeof e.enable !== "object" || typeof e.enable.field !== "string")) bad("entry.enable must be {field} or null");
      if (e.label != null && (typeof e.label !== "object" || typeof e.label.field !== "string")) bad("entry.label must be {field} or null");
      if (e.failure != null) {
        const f = e.failure;
        if (typeof f !== "object" || typeof f.field !== "string" || typeof f.block !== "string" || !Array.isArray(f.blockableEvents)) {
          bad("entry.failure must be {field, block, blockableEvents} or null");
        } else {
          for (const ev of f.blockableEvents) {
            if (!EVENT.test(ev)) bad(`failure.blockableEvents entry "${ev}" is not an event name`);
            else if (p.events != null && !p.events[ev]) {
              bad(`failure.blockableEvents names "${ev}", which is not in events`);
            }
          }
        }
      }
      if (!Array.isArray(e.allowedKeys) || e.allowedKeys.some((k) => typeof k !== "string")) {
        bad("entry.allowedKeys must be a string array");
      }
      if (e.allowedKeysByType != null) {
        if (typeof e.allowedKeysByType !== "object") bad("entry.allowedKeysByType must be an object");
        else {
          for (const [tv, keys] of Object.entries(e.allowedKeysByType)) {
            if (!Array.isArray(keys) || keys.some((k) => typeof k !== "string")) {
              bad(`allowedKeysByType["${tv}"] must be a string array`);
            }
          }
        }
      }
    }
    if (c.facts != null && typeof c.facts !== "object") bad("config.facts must be an object");
  }

  if (p.runtime != null) {
    const r = p.runtime;
    if (typeof r !== "object" || r === null) bad("runtime must be an object");
    else {
      const i = r.input;
      if (typeof i !== "object" || i === null) bad("runtime.input must be an object");
      else if (i.fieldNames == null || i.eventNames == null || i.toolNames == null) {
        bad("runtime.input needs fieldNames, eventNames, toolNames");
      }
      const o = r.output;
      const OUTPUT_KEYS = ["strict", "hookEventName", "additionalContext", "permissionDecision", "updatedInput", "permissionRequest", "universal", "block", "exit2", "plainStdoutContext"];
      if (typeof o !== "object" || o === null) bad("runtime.output must be an object");
      else {
        for (const key of OUTPUT_KEYS) if (o[key] == null) bad(`runtime.output.${key} is required`);
        if (o.hookEventName != null && !["required", "optional", "forbidden"].includes(o.hookEventName)) bad("runtime.output.hookEventName is unknown");
        if (o.exit2 != null && (!Array.isArray(o.exit2?.blocks) || o.exit2.blocks.some((ev) => !EVENT.test(ev)))) {
          bad("runtime.output.exit2.blocks must be an event-name array");
        }
        if (o.plainStdoutContext != null && !Array.isArray(o.plainStdoutContext)) bad("plainStdoutContext must be an array");
        if (o.maxOutputBytes != null && (!Number.isInteger(o.maxOutputBytes) || o.maxOutputBytes < 1)) bad("runtime.output.maxOutputBytes must be a positive integer");
      }
    }
  }

  const v = p.verified;
  if (v != null) {
    if (typeof v !== "object") bad("verified must be an object");
    else if (typeof v.retrieved !== "string" || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(v.retrieved)) {
      bad("verified.retrieved must be YYYY-MM-DD");
    }
  }
  return problems;
}

test("every profile file loads and names itself after the file", () => {
  assert.ok(FILE_IDS.length >= 5, `expected at least five profiles, found ${FILE_IDS.join(", ")}`);
  for (const id of FILE_IDS) {
    const p = loadProfile(id);
    assert.equal(p.host, id);
    assert.equal(p.profileVersion, 1);
  }
});

test("profiles have no duplicate native event names", () => {
  for (const id of FILE_IDS) {
    const p = loadProfile(id);
    const natives = Object.values(p.events).map((e) => e.native);
    assert.equal(natives.length, new Set(natives).size, `${id}: duplicate native event names`);
  }
});

test("blockableEvents entries are declared events", () => {
  for (const id of FILE_IDS) {
    const p = loadProfile(id);
    const blockable = p.config.entry.failure?.blockableEvents ?? [];
    for (const ev of blockable) {
      assert.ok(p.events[ev], `${id}: blockableEvents names unknown event "${ev}"`);
    }
    for (const ev of p.runtime?.output?.exit2?.blocks ?? []) {
      assert.ok(p.events[ev], `${id}: exit2.blocks names unknown event "${ev}"`);
    }
    for (const ev of p.runtime?.output?.plainStdoutContext ?? []) {
      assert.ok(p.events[ev], `${id}: plainStdoutContext names unknown event "${ev}"`);
    }
  }
});

test("profiles satisfy the hand-written structural check of the host-profile schema", () => {
  for (const id of FILE_IDS) {
    const raw = JSON.parse(readFileSync(join(PROFILES_DIR, `${id}.json`), "utf8"));
    const problems = structuralProblems(raw, id);
    assert.deepEqual(problems, [], `${id} structural problems`);
  }
});

test("loadProfile throws an error naming the id when absent", () => {
  assert.throws(() => loadProfile("no-such-host"), /"no-such-host"/);
});
