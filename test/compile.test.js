// Entry rendering: argv and shell forms on both platforms, timeout rounding,
// the overhead constant, enable/failure/label fields, and parseOwnEntry
// round-trips for every installed profile.
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadProfile } from "../lib/profile.js";
import { compileUnit, parseOwnEntry, ENTRY_OVERHEAD_MS } from "../lib/compile.js";
import { profileIds } from "../lib/profile.js";

const zcode = loadProfile("zcode");
const codex = loadProfile("codex");
const copilot = loadProfile("copilot");
const gemini = loadProfile("gemini-cli");
const claudeCode = loadProfile("claude-code");

const NODE = "C:/Program Files/nodejs/node.exe";
const CLI = "D:/My Tools/hook-units/cli.js";
const CTX = { nodePath: NODE, cliPath: CLI, scope: "user" };

function unit(id, overrides = {}) {
  return { id, event: "PreToolUse", run: ["{node}", "{provider}/run.mjs"], ...overrides };
}

test("ENTRY_OVERHEAD_MS is 2000", () => {
  assert.equal(ENTRY_OVERHEAD_MS, 2000);
});

test("argv rendering on an argv-form profile", () => {
  const r = compileUnit(unit("repo/alpha"), "repo", zcode, CTX);
  assert.equal(r.entry.type, "process");
  assert.equal(r.entry.command, NODE);
  assert.deepEqual(r.entry.args, [CLI, "exec", "--host", "zcode", "--unit", "repo/alpha"]);
  assert.equal(r.entry.timeoutMs, 12000);
  assert.equal(r.entry.enabled, true);
  assert.equal("onError" in r.entry, false, "default continue emits no failure field");
  assert.deepEqual(Object.keys(r.entry).sort(), ["args", "command", "enabled", "timeoutMs", "type"]);
});

test("argv rendering on the documented exec-form profiles", () => {
  for (const profile of [claudeCode, copilot]) {
    const commandKey = profile.config.entry.exec.commandKey;
    const argsKey = profile.config.entry.exec.argsKey;
    const r = compileUnit(unit("demo/alpha"), "demo", profile, CTX);
    assert.equal(r.entry[commandKey], NODE, `${profile.host} command key`);
    assert.deepEqual(r.entry[argsKey], [CLI, "exec", "--host", profile.host, "--unit", "demo/alpha"]);
  }
});

test("shell rendering on win32 spells the command for cmd.exe and PowerShell alike", () => {
  const r = compileUnit(unit("demo/alpha"), "demo", codex, { ...CTX, platform: "win32" });
  // A quoted command name is not a call in PowerShell, so the spaced node
  // path is spelled by its bare file name; a spaced argument is double-quoted.
  assert.equal(
    r.entry.command,
    'node.exe "D:/My Tools/hook-units/cli.js" exec --host codex --unit demo/alpha',
  );
  assert.equal(r.entry.timeout, 12);
  assert.deepEqual(Object.keys(r.entry).sort(), ["command", "timeout", "type"]);
  assert.deepEqual(r.verdicts, []);
});

test("an interpreter path that needs no quotes stays absolute under cmd+powershell", () => {
  const r = compileUnit(unit("demo/alpha"), "demo", codex, { ...CTX, nodePath: "C:/nodejs/node.exe", platform: "win32" });
  assert.equal(r.entry.command, 'C:/nodejs/node.exe "D:/My Tools/hook-units/cli.js" exec --host codex --unit demo/alpha');
});

test("cmd+powershell refuses what the two shells read differently", () => {
  // A character with two readings inside double quotes, wherever it sits.
  for (const cliPath of ["D:/My $Tools/hook-units/cli.js", "D:/My%20Tools/hook-units/cli.js", "D:/My`Tools/hook-units/cli.js", 'D:/My"Tools/hook-units/cli.js']) {
    const r = compileUnit(unit("demo/alpha"), "demo", codex, { ...CTX, cliPath, platform: "win32" });
    assert.equal(r.entry, null, cliPath);
    assert.equal(r.verdicts.length, 1, cliPath);
    assert.equal(r.verdicts[0].code, "policy-unexpressible");
    assert.equal(r.verdicts[0].level, "error");
    // The one-shell rules still find a quoting for it.
    const posix = compileUnit(unit("demo/alpha"), "demo", codex, { ...CTX, cliPath, platform: "linux" });
    assert.ok(posix.entry, cliPath);
  }
  // An interpreter whose file name is no safer than its directory.
  const odd = compileUnit(unit("demo/alpha"), "demo", codex, { ...CTX, nodePath: "C:/My Node/n$ode.exe", platform: "win32" });
  assert.equal(odd.entry, null);
  assert.equal(odd.verdicts[0].code, "policy-unexpressible");
});

test("the cmd rule stays available to a profile that names it", () => {
  const exec = { ...codex.config.entry.exec, quoting: { win32: "cmd", posix: "sh" } };
  const cmdProfile = { ...codex, config: { ...codex.config, entry: { ...codex.config.entry, exec } } };
  const r = compileUnit(unit("demo/alpha"), "demo", cmdProfile, { ...CTX, platform: "win32" });
  assert.equal(
    r.entry.command,
    '"C:/Program Files/nodejs/node.exe" "D:/My Tools/hook-units/cli.js" exec --host codex --unit demo/alpha',
  );
});

test("shell rendering uses sh quoting on posix", () => {
  const r = compileUnit(unit("demo/alpha"), "demo", codex, { ...CTX, platform: "linux" });
  assert.equal(
    r.entry.command,
    `'C:/Program Files/nodejs/node.exe' 'D:/My Tools/hook-units/cli.js' exec --host codex --unit demo/alpha`,
  );
});

test("shell rendering applies the powershell rules with the call operator", () => {
  const r = compileUnit(unit("demo/alpha"), "demo", gemini, { ...CTX, platform: "win32" });
  assert.equal(
    r.entry.command,
    `& 'C:/Program Files/nodejs/node.exe' 'D:/My Tools/hook-units/cli.js' exec --host gemini-cli --unit demo/alpha`,
  );
  assert.equal(r.entry.timeout, 12000, "ms-unit hosts keep milliseconds");
  assert.equal(r.entry.name, "demo/alpha", "label field carries the unit id");
});

test("timeout rounding: ms stays exact, seconds round up", () => {
  const z5 = compileUnit(unit("demo/a", { timeoutMs: 5000 }), "demo", zcode, CTX);
  assert.equal(z5.entry.timeoutMs, 7000);
  const z5b = compileUnit(unit("demo/a", { timeoutMs: 5001 }), "demo", zcode, CTX);
  assert.equal(z5b.entry.timeoutMs, 7001);
  const c5 = compileUnit(unit("demo/a", { timeoutMs: 5000 }), "demo", codex, { ...CTX, platform: "win32" });
  assert.equal(c5.entry.timeout, 7);
  const c5b = compileUnit(unit("demo/a", { timeoutMs: 5001 }), "demo", codex, { ...CTX, platform: "win32" });
  assert.equal(c5b.entry.timeout, 8);
});

test("failure field lands only for block on a blockable event", () => {
  const blocked = compileUnit(unit("demo/guard", { onError: "block" }), "demo", zcode, CTX);
  assert.equal(blocked.entry.onError, "deny");
  const allowed = compileUnit(unit("demo/guard", { event: "Stop", onError: "block" }), "demo", zcode, CTX);
  assert.equal(allowed.entry, null, "policy-unexpressible units land nothing");
  const codexBlock = compileUnit(unit("demo/guard", { onError: "block" }), "demo", codex, { ...CTX, platform: "win32" });
  assert.equal(codexBlock.entry.onFailure, "block");
});

test("profiles without enable/failure/label fields omit those keys", () => {
  const r = compileUnit(unit("demo/alpha"), "demo", copilot, CTX);
  assert.deepEqual(Object.keys(r.entry).sort(), ["args", "exec", "timeoutSec", "type"]);
  assert.equal(r.entry.timeoutSec, 12);
});

test("internal rendering errors return an error verdict and no entry", () => {
  const broken = JSON.parse(JSON.stringify(zcode));
  broken.config.entry.allowedKeys = ["type", "command"];
  delete broken.config.entry.allowedKeysByType;
  const r = compileUnit(unit("demo/alpha"), "demo", broken, CTX);
  const internal = r.verdicts.find((v) => v.code === "schema-invalid" && /internal rendering error/.test(v.message));
  assert.ok(internal, "expected an internal rendering error verdict");
  assert.equal(internal.level, "error");
  assert.equal(r.entry, null);
});

// --- parseOwnEntry -------------------------------------------------------------

test("parseOwnEntry round-trips every installed profile", () => {
  for (const id of profileIds()) {
    const profile = loadProfile(id);
    for (const platform of [process.platform, process.platform === "win32" ? "linux" : "win32"]) {
      const r = compileUnit(unit("demo/round-trip"), "demo", profile, { ...CTX, platform });
      assert.ok(r.entry, `${id} (${platform}) should render`);
      assert.equal(parseOwnEntry(r.entry, profile), "demo/round-trip", `${id} (${platform}) round-trip`);
    }
  }
});

test("parseOwnEntry returns null for foreign entries", () => {
  assert.equal(parseOwnEntry({ type: "command", command: "echo hi" }, zcode), null);
  assert.equal(parseOwnEntry({ type: "command", command: "echo hi" }, codex), null);
  assert.equal(parseOwnEntry(null, codex), null);
  assert.equal(parseOwnEntry({}, codex), null);
});

test("parseOwnEntry rejects entries invoking another host", () => {
  const foreignArgv = {
    type: "command",
    command: NODE,
    args: [CLI, "exec", "--host", "codex", "--unit", "demo/alpha"],
    timeout: 12,
  };
  assert.equal(parseOwnEntry(foreignArgv, claudeCode), null);
  const ownArgv = {
    ...foreignArgv,
    args: [CLI, "exec", "--host", "claude-code", "--unit", "demo/alpha"],
  };
  assert.equal(parseOwnEntry(ownArgv, claudeCode), "demo/alpha");

  const foreignShell = {
    type: "command",
    command: `'${NODE}' '${CLI}' exec --host gemini-cli --unit demo/other`,
    timeout: 12,
  };
  assert.equal(parseOwnEntry(foreignShell, codex), null);
  assert.equal(parseOwnEntry(foreignShell, gemini), "demo/other");
});

test("parseOwnEntry reads ids out of quoted shell strings from real carriers", () => {
  const win32Shell = {
    type: "command",
    command: '"C:\\Program Files\\nodejs\\node.exe" "D:\\My Tools\\hook-units\\cli.js" exec --host codex --unit repo/md-triage',
    timeout: 12,
  };
  assert.equal(parseOwnEntry(win32Shell, codex), "repo/md-triage");
  // The cmd+powershell spelling: bare command name, double-quoted spaced path.
  const bothShells = {
    type: "command",
    command: 'node.exe "D:\\My Tools\\hook-units\\cli.js" exec --host codex --unit repo/md-triage',
    timeout: 12,
  };
  assert.equal(parseOwnEntry(bothShells, codex), "repo/md-triage");
});
