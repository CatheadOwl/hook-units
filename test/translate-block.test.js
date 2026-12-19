// translateBlock: a provider's exit-2 block reaches the host as exit code 2
// only where the host can see that code; elsewhere it travels as JSON, in the
// same shape a provider's own decision block gets.
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadProfile } from "../lib/profile.js";
import { translateBlock, translateFailure } from "../lib/runtime/translate.js";

const unit = (event = "PreToolUse", overrides = {}) => ({ id: "t/u", event, onError: "continue", ...overrides });
const output = (overrides = {}) => ({
  strict: true,
  hookEventName: "required",
  additionalContext: "hookSpecificOutput",
  permissionDecision: "hookSpecificOutput",
  updatedInput: "unsupported",
  permissionRequest: "unsupported",
  universal: {},
  block: "json",
  exit2: { blocks: ["PreToolUse", "Stop"] },
  plainStdoutContext: [],
  ...overrides,
});
const profile = (overrides) => ({ host: "t", runtime: { input: { eventNames: "general" }, output: output(overrides) } });

test("exit 2 where the host can see it, JSON where it cannot", () => {
  const seen = [];
  assert.deepEqual(translateBlock("no", profile(), unit(), seen, "linux"), { stdout: "", stderr: "no", exit: 2 });
  assert.deepEqual(seen, []);
  const masked = [];
  const listed = { blocks: ["PreToolUse", "Stop"], unreliablePlatforms: ["win32"] };
  const json = translateBlock("no", profile({ exit2: listed }), unit(), masked, "win32");
  assert.deepEqual(JSON.parse(json.stdout), { decision: "block", reason: "no" });
  assert.equal(json.exit, 0);
  assert.deepEqual(masked, ["exit code 2 does not reach this host on win32; the block travels as JSON"]);
});

test("a platform the profile does not list still gets exit 2", () => {
  const p = profile({ exit2: { blocks: ["PreToolUse"], unreliablePlatforms: ["darwin"] } });
  assert.deepEqual(translateBlock("no", p, unit(), [], "win32"), { stdout: "", stderr: "no", exit: 2 });
});

test("an event outside exit2.blocks is the same JSON block, without a warning", () => {
  const warnings = [];
  const r = translateBlock("late", profile(), unit("PostToolUse"), warnings, "linux");
  assert.deepEqual(JSON.parse(r.stdout), { decision: "block", reason: "late" });
  assert.deepEqual(warnings, []);
});

test("no JSON block on the host: downgraded with a warning either way", () => {
  const unlisted = [];
  const exitOnly = { block: "exit2", exit2: { blocks: ["Stop"] } };
  assert.deepEqual(translateBlock("late", profile(exitOnly), unit("PostToolUse"), unlisted, "linux"), { stdout: "", stderr: "", exit: 0 });
  assert.match(unlisted[0], /does not support blocking/);
  const masked = [];
  const both = { block: "exit2", exit2: { blocks: ["PreToolUse"], unreliablePlatforms: ["win32"] } };
  assert.deepEqual(translateBlock("no", profile(both), unit(), masked, "win32"), { stdout: "", stderr: "", exit: 0 });
  assert.match(masked[0], /does not reach this host on win32 and the host takes no JSON block/);
});

test("the real codex profile: exit 2 on posix, JSON on win32; onError block takes the same road", () => {
  const codex = loadProfile("codex");
  assert.deepEqual(translateBlock("no", codex, unit(), [], "linux"), { stdout: "", stderr: "no", exit: 2 });
  const warnings = [];
  const json = translateBlock("no", codex, unit(), warnings, "win32");
  assert.deepEqual(JSON.parse(json.stdout), { decision: "block", reason: "no" });
  assert.equal(json.exit, 0);
  const failed = translateFailure("provider failed (boom)", codex, unit("PreToolUse", { onError: "block" }), [], "win32");
  assert.deepEqual(JSON.parse(failed.stdout), { decision: "block", reason: "provider failed (boom)" });
});
