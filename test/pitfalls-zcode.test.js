// The twelve pitfalls of the bundled ZCode troubleshooting skill
// (diagnosing-hooks SKILL.md section 4), each shown to be prevented or
// detected by hook-units: a validator verdict, the shape of the rendered
// entry, or (runtime-only) an assertion on the profile mapping plus a note
// naming the runtime test that covers it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadProfile, translateMatch, simpleListTokens } from "../lib/profile.js";
import { validateForHost } from "../lib/validate.js";
import { compileUnit } from "../lib/compile.js";

const zcode = loadProfile("zcode");
const codex = loadProfile("codex");
const gemini = loadProfile("gemini-cli");
const CTX = { nodePath: "C:/Program Files/nodejs/node.exe", cliPath: "D:/x/cli.js", scope: "user" };

function unit(overrides = {}) {
  return { id: "demo/pitfall", event: "PreToolUse", run: ["{node}", "{provider}/run.mjs"], ...overrides };
}

function codes(verdicts, code) {
  return verdicts.filter((v) => v.code === code);
}

test("pitfall 1: configuration-file hooks are disabled by default", () => {
  // ZCode needs hooks.enabled true on the hooks value; the profile carries it
  // as requiredFlags so landing writes the flag by construction.
  assert.deepEqual(zcode.config.layout.requiredFlags, { enabled: true });
  assert.equal(zcode.config.layout.eventsKey, "events");
});

test("pitfall 2: a wrong event name never triggers", () => {
  const bad = validateForHost(unit({ event: "Notification" }), "demo", zcode, {});
  assert.equal(codes(bad.verdicts, "event-unsupported").length, 1);
  assert.equal(codes(bad.verdicts, "event-unsupported")[0].level, "error");
  const good = validateForHost(unit({ event: "PostToolUseFailure" }), "demo", zcode, {});
  assert.equal(codes(good.verdicts, "event-unsupported").length, 0);
});

test("pitfall 3: a matcher that cannot match, and invalid regexes", () => {
  const invalid = validateForHost(unit({ match: { pattern: "(never" } }), "demo", zcode, {});
  assert.equal(codes(invalid.verdicts, "matcher-invalid").length, 1, "the validator refuses patterns that cannot compile");
  // The alias law is data: Agent matches both spellings, exactly as the skill says.
  const alias = translateMatch({ tools: ["Agent"] }, zcode, "PreToolUse");
  assert.equal(alias.matcher, "Agent|Task");
  // Case matters: an all-lowercase token passes through verbatim, uncorrected.
  const lowered = translateMatch({ tools: ["bash"] }, zcode, "PreToolUse");
  assert.equal(lowered.matcher, "bash");
  assert.deepEqual(simpleListTokens("Edit, Write"), ["Edit", "Write"]);
});

test("pitfall 4: scripts without an executable bit", () => {
  // The rendered entry always spawns node.exe with the script as an argument,
  // so the script's own permission bit never matters.
  const r = compileUnit(unit({ id: "demo/interp", run: ["{node}", "{provider}/hook.mjs"] }), "demo", zcode, CTX);
  assert.equal(r.entry.command, CTX.nodePath);
  assert.deepEqual(r.entry.args, [CTX.cliPath, "exec", "--host", "zcode", "--unit", "demo/interp"]);
});

test("pitfall 5: template variables that cannot expand", () => {
  const unknown = validateForHost(unit({ run: ["{node}", "{skills-root}/x.mjs"] }), "demo", zcode, {});
  assert.equal(codes(unknown.verdicts, "placeholder-unknown").length, 1);
  const withAnchor = validateForHost(unit({ run: ["{node}", "{skills-root}/x.mjs"] }), "demo", zcode, {
    anchors: { "skills-root": "C:/skills" },
  });
  assert.equal(codes(withAnchor.verdicts, "placeholder-unknown").length, 0);
  const tool = validateForHost(unit({ match: { tools: ["NotebookEdit"] } }), "demo", gemini, {});
  assert.equal(codes(tool.verdicts, "tool-unsupported").length, 1, "a tool the host vocabulary lacks is reported");
});

test("pitfall 6: the timeout unit is mistaken (seconds vs milliseconds)", () => {
  assert.equal(zcode.config.entry.timeout.field, "timeoutMs");
  assert.equal(zcode.config.entry.timeout.unit, "ms");
  assert.equal(codex.config.entry.timeout.field, "timeout");
  assert.equal(codex.config.entry.timeout.unit, "s");
  const z = compileUnit(unit({ timeoutMs: 5 }), "demo", zcode, CTX);
  assert.equal(z.entry.timeoutMs, 2005, "a millisecond budget stays a millisecond number");
  assert.equal("timeout" in z.entry, false, "no seconds field is ever emitted on an ms host");
  const c = compileUnit(unit({ timeoutMs: 5 }), "demo", codex, { ...CTX, platform: "win32" });
  assert.equal(c.entry.timeout, Math.ceil((5 + 2000) / 1000));
  assert.equal("timeoutMs" in c.entry, false, "no millisecond field is ever emitted on an s host");
});

test("pitfall 7: command and process fields mixed drop the hook", () => {
  const processKeys = zcode.config.entry.allowedKeysByType.process;
  const r = compileUnit(unit({ id: "demo/keys" }), "demo", zcode, CTX);
  for (const key of Object.keys(r.entry)) {
    assert.ok(processKeys.includes(key), `rendered key "${key}" is in the process key set`);
  }
  assert.ok(!processKeys.includes("timeout"), "process hooks take timeoutMs, not timeout");
  assert.ok(!processKeys.includes("shell"), "process hooks take no shell field");
  const c = compileUnit(unit({ id: "demo/keys" }), "demo", codex, { ...CTX, platform: "win32" });
  assert.deepEqual(Object.keys(c.entry).sort(), ["command", "timeout", "type"]);
});

test("pitfall 8: JSON output fails the strict schema", () => {
  // Detection is data: strict output plus a required event name. The runtime
  // encoding itself is covered by the output-mapping tests in test/runtime*.js
  // (runtime suite, zcode output section).
  assert.equal(zcode.runtime.output.strict, true);
  assert.equal(zcode.runtime.output.hookEventName, "required");
});

test("pitfall 9: assuming async runs in the background", () => {
  // The unit format has no async field and the process key set has no async
  // key, so hook-units can never emit the misleading flag.
  assert.ok(!zcode.config.entry.allowedKeysByType.process.includes("async"));
  const r = compileUnit(unit({ id: "demo/async" }), "demo", zcode, CTX);
  assert.ok(!("async" in r.entry));
});

test("pitfall 10: cross-platform shell failures", () => {
  // argv-form hosts never involve a shell.
  for (const profile of [zcode, loadProfile("claude-code"), loadProfile("copilot")]) {
    assert.equal(profile.config.entry.exec.form, "argv");
  }
  // shell-form hosts get per-platform quoting: on win32 the command name is
  // never quoted (a spaced node path is spelled by its bare file name, so the
  // string also parses in PowerShell), on posix sh single-quotes the path.
  const cWin = compileUnit(unit({ id: "demo/shell" }), "demo", codex, { ...CTX, platform: "win32" });
  const cPosix = compileUnit(unit({ id: "demo/shell" }), "demo", codex, { ...CTX, platform: "linux" });
  assert.match(cWin.entry.command, /^node\.exe /);
  assert.equal(cWin.entry.command.includes('"'), false);
  assert.match(cPosix.entry.command, /^'C:\/Program Files\/nodejs\/node\.exe' /);
});

test("pitfall 11: a hook blocks the session unexpectedly", () => {
  const stopBlock = validateForHost(unit({ event: "Stop", onError: "block" }), "demo", zcode, {});
  assert.equal(codes(stopBlock.verdicts, "policy-unexpressible").length, 1);
  const preBlock = validateForHost(unit({ onError: "block" }), "demo", zcode, {});
  assert.equal(codes(preBlock.verdicts, "policy-unexpressible").length, 0);
  const rendered = compileUnit(unit({ id: "demo/guard", onError: "block" }), "demo", zcode, CTX);
  assert.equal(rendered.entry.onError, "deny", "block renders the host's deny value");
  const plain = compileUnit(unit({ id: "demo/plain" }), "demo", zcode, CTX);
  assert.equal("onError" in plain.entry, false);
});

test("pitfall 12: trusting hooks to run without the host's trust step", () => {
  // User-scope configuration hooks have no trust gate; workspace hooks do
  // (official docs: a Trust button, pending-review hooks do not run). The
  // validator never emits this; the landing engine reports trust-required when
  // the carrier's admission is "trust" (unit-format section 6).
  assert.equal(zcode.config.carriers.user.admission, undefined);
  assert.equal(zcode.config.carriers.project.admission, "trust");
  // The host that gates definitions by per-definition hash records it too.
  assert.equal(codex.config.carriers.user.admission, "trust");
  assert.equal(codex.config.carriers.project.admission, "trust");
  assert.equal(codex.config.facts.trust, "hash-per-definition");
  assert.match(zcode.config.facts.trust, /workspace/);
  // Runtime-side trust behavior is the runtime suite's subject (test/runtime*.js).
});
