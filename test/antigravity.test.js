// Draft profile checks for the public Antigravity profile data.
// All filesystem work stays inside a temporary directory.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { loadProfile } from "../lib/profile.js";
import { validateForHost } from "../lib/validate.js";
import { compileUnit, parseOwnEntry } from "../lib/compile.js";
import { land, retract } from "../lib/land.js";
import { normalizeInput } from "../lib/runtime/normalize.js";

function tempEnv(t, label) {
  const root = mkdtempSync(path.join(os.tmpdir(), `hook-units-${label}-`));
  const userHome = path.join(root, "home");
  const unitsHome = path.join(root, "units-home");
  mkdirSync(userHome, { recursive: true });
  mkdirSync(unitsHome, { recursive: true });
  const prevHome = process.env.HOOK_UNITS_HOME;
  const prevUser = process.env.HOOK_UNITS_USER_HOME;
  process.env.HOOK_UNITS_HOME = unitsHome;
  process.env.HOOK_UNITS_USER_HOME = userHome;
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOOK_UNITS_HOME;
    else process.env.HOOK_UNITS_HOME = prevHome;
    if (prevUser === undefined) delete process.env.HOOK_UNITS_USER_HOME;
    else process.env.HOOK_UNITS_USER_HOME = prevUser;
    rmSync(root, { recursive: true, force: true });
  });
  return { root, userHome, unitsHome };
}

test("antigravity: validates, compiles and round-trips parseOwnEntry", () => {
  const profile = loadProfile("antigravity");
  const unit = {
    id: "demo/check",
    event: "PreToolUse",
    match: { tools: ["Bash", "Edit"] },
    run: ["{node}", "{provider}/check.mjs"],
    timeoutMs: 5000,
  };
  const result = validateForHost(unit, "demo", profile, { scope: "user" });
  const verdicts = Array.isArray(result) ? result : result.verdicts;
  assert.deepEqual(verdicts.filter((v) => v.level === "error"), []);
  const compiled = compileUnit(unit, "demo", profile, { scope: "user" });
  assert.equal(compiled.event, "PreToolUse");
  assert.equal(compiled.matcher, "run_command|edit_file");
  assert.equal(compiled.entry.type, "command");
  assert.equal(compiled.entry.timeout, 7);
  assert.equal(parseOwnEntry(compiled.entry, profile), "demo/check");
});

test("antigravity: land and retract touch only /hook-units and preserve foreign named groups", (t) => {
  const { userHome, root } = tempEnv(t, "ag-land");
  const profile = loadProfile("antigravity");
  const carrier = path.join(userHome, ".gemini", "config", "hooks.json");
  mkdirSync(path.dirname(carrier), { recursive: true });
  const foreignGroup = {
    "my-linter": {
      enabled: true,
      PostToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command: "./lint.sh", timeout: 10 }] }],
    },
  };
  const pristine = JSON.stringify(foreignGroup, null, 2) + "\n";
  writeFileSync(carrier, pristine);

  const manifestPath = path.join(root, "hook-units.json");
  const manifest = {
    formatVersion: 1,
    provider: "demo",
    units: [
      {
        id: "demo/bash-gate",
        event: "PreToolUse",
        match: { tools: ["Bash"] },
        run: ["{node}", "{provider}/gate.mjs"],
        timeoutMs: 5000,
      },
    ],
  };
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");

  const landed = land({
    manifests: [{ path: manifestPath, manifest }],
    profiles: [profile],
    scope: "user",
    ctx: { allowRealCarriers: false },
  });
  assert.equal(landed.fatal, false);
  assert.deepEqual(landed.conflicts, []);
  const afterLand = JSON.parse(readFileSync(carrier, "utf8"));
  assert.deepEqual(afterLand["my-linter"], foreignGroup["my-linter"]);
  assert.equal(afterLand["hook-units"].enabled, true);
  assert.equal(afterLand["hook-units"].PreToolUse[0].matcher, "run_command");

  const removed = retract({
    manifests: [{ path: manifestPath, manifest }],
    profiles: [profile],
    scope: "user",
    ctx: { allowRealCarriers: false },
  });
  assert.equal(removed.fatal, false);
  assert.deepEqual(removed.conflicts, []);
  const afterRemove = JSON.parse(readFileSync(carrier, "utf8"));
  assert.deepEqual(afterRemove["my-linter"], foreignGroup["my-linter"]);
  assert.deepEqual(afterRemove["hook-units"], { enabled: true });
});

test("antigravity: camelCase input fields normalize to the general contract", () => {
  const profile = loadProfile("antigravity");
  const out = normalizeInput(
    {
      hookEventName: "PreToolUse",
      cwd: "/tmp/proj",
      conversationId: "conv-1",
      transcriptPath: "/tmp/t.jsonl",
      tool_name: "run_command",
    },
    profile,
    { event: "PreToolUse" },
    "/tmp/proj",
  );
  assert.equal(out.hook_event_name, "PreToolUse");
  assert.equal(out.cwd, "/tmp/proj");
  assert.equal(out.session_id, "conv-1");
  assert.equal(out.transcript_path, "/tmp/t.jsonl");
  assert.equal(out.tool_name, "Bash");
});
