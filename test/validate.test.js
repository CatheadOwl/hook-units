// One test per unit-format section-6 verdict code (firing and non-firing),
// the no-host-names-in-source rule for the core modules, and a
// new-host-by-data-only check with a synthetic profile.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { loadProfile, profileIds, translateMatch } from "../lib/profile.js";
import { validateManifestShape, validateForHost, validateManifest, isFatalCode, effectiveUnit } from "../lib/validate.js";
import { compileUnit } from "../lib/compile.js";

const zcode = loadProfile("zcode");
const codex = loadProfile("codex");
const copilot = loadProfile("copilot");
const gemini = loadProfile("gemini-cli");

const CTX = { cliPath: "D:/x/cli.js", nodePath: "C:/n/node.exe", scope: "user" };

function unit(overrides = {}) {
  return {
    id: "demo/alpha",
    event: "PreToolUse",
    run: ["{node}", "{provider}/run.mjs"],
    ...overrides,
  };
}

function codes(verdicts, code) {
  return verdicts.filter((v) => v.code === code);
}

// --- schema-invalid ---------------------------------------------------------

test("schema-invalid fires on a manifest that breaks section 1-3 rules", () => {
  const verdicts = validateManifestShape({
    formatVersion: 1,
    provider: "demo",
    units: [
      { id: "other/beta", event: "PreToolUse", run: ["x"] },
      { id: "demo/gamma", event: "PreToolUse", run: ["x"], match: { tools: ["Bash"], pattern: "Bash" } },
      { id: "demo/delta", event: "PreToolUse", run: ["x"], timeoutMs: 0 },
    ],
  });
  assert.ok(codes(verdicts, "schema-invalid").length >= 3);
  assert.ok(verdicts.every((v) => v.level === "error"));
});

test("schema-invalid stays silent on a well-formed unit", () => {
  const r = validateForHost(unit({ match: { tools: ["Bash"] } }), "demo", zcode, {});
  assert.equal(codes(r.verdicts, "schema-invalid").length, 0);
});

test("matcher-not-applicable fires when the host does no matching on the event", () => {
  const r = validateForHost(unit({ event: "SessionStart", match: { pattern: "startup" } }), "demo", codex, {});
  const v = codes(r.verdicts, "matcher-not-applicable");
  assert.equal(v.length, 1);
  assert.equal(v[0].level, "error");
  assert.match(v[0].message, /codex/);
  assert.match(v[0].message, /SessionStart/);
  assert.equal(r.matcher, null, "the reported matcher is null");
  const c = compileUnit(unit({ id: "demo/nomatch", event: "SessionStart", match: { pattern: "startup" } }), "demo", codex, CTX);
  assert.equal(c.entry, null, "the unit lands nothing on that host");
});

test("matcher-not-applicable stays silent when the host matches the event", () => {
  const r = validateForHost(unit({ event: "SessionStart", match: { pattern: "startup" } }), "demo", zcode, {});
  assert.equal(codes(r.verdicts, "matcher-not-applicable").length, 0, "SessionStart target is source here");
  assert.equal(r.matcher, "startup");
});

test("matcher-not-applicable never fires for a unit without a match", () => {
  const r = validateForHost(unit({ event: "SessionStart" }), "demo", codex, {});
  assert.equal(codes(r.verdicts, "matcher-not-applicable").length, 0);
  const star = validateForHost(unit({ event: "SessionStart", match: { pattern: "*" } }), "demo", codex, {});
  assert.equal(codes(star.verdicts, "matcher-not-applicable").length, 0, "a match-all matcher translates to null");
  assert.equal(star.matcher, null);
});

test("a star pattern is match-all on every installed profile", () => {
  for (const profile of profileIds().map(loadProfile)) {
    const star = translateMatch({ pattern: "*" }, profile, "PreToolUse");
    assert.deepEqual(star, { matcher: null, verdicts: [] }, `${profile.host}: "*" translates to no matcher`);
    const doubleStar = translateMatch({ pattern: "**" }, profile, "PreToolUse");
    assert.deepEqual(doubleStar, { matcher: null, verdicts: [] }, `${profile.host}: "**" translates to no matcher`);
  }
});

// --- duplicate-id -----------------------------------------------------------

test("duplicate-id fires on repeated ids in one manifest", () => {
  const u = { id: "demo/alpha", event: "Stop", run: ["x"] };
  const verdicts = validateManifestShape({ formatVersion: 1, provider: "demo", units: [u, { ...u }] });
  assert.equal(codes(verdicts, "duplicate-id").length, 1);
  assert.equal(isFatalCode("duplicate-id"), true);
});

test("duplicate-id stays silent on distinct ids", () => {
  const verdicts = validateManifestShape({
    formatVersion: 1,
    provider: "demo",
    units: [
      { id: "demo/alpha", event: "Stop", run: ["x"] },
      { id: "demo/beta", event: "Stop", run: ["x"] },
    ],
  });
  assert.equal(codes(verdicts, "duplicate-id").length, 0);
});

// --- host-not-allowed (info since the 2026-12-14 spec update) ---------------

test("host-not-allowed fires as info when the unit excludes the host", () => {
  const r = validateForHost(unit({ hosts: ["zcode"] }), "demo", codex, {});
  const v = codes(r.verdicts, "host-not-allowed");
  assert.equal(v.length, 1);
  assert.equal(v[0].level, "info");
  assert.equal(r.matcher, null);
});

test("host-not-allowed stays silent when the host is listed", () => {
  const r = validateForHost(unit({ hosts: ["zcode", "codex"] }), "demo", codex, {});
  assert.equal(codes(r.verdicts, "host-not-allowed").length, 0);
});

// --- event-unsupported --------------------------------------------------------

test("event-unsupported fires on an event the host lacks", () => {
  const r = validateForHost(unit({ event: "Notification" }), "demo", zcode, {});
  assert.equal(codes(r.verdicts, "event-unsupported").length, 1);
  assert.equal(codes(r.verdicts, "event-unsupported")[0].level, "error");
});

test("event-unsupported stays silent on a supported event", () => {
  const r = validateForHost(unit({ event: "PostToolUse" }), "demo", zcode, {});
  assert.equal(codes(r.verdicts, "event-unsupported").length, 0);
});

// --- tool-unsupported ---------------------------------------------------------

test("tool-unsupported fires when a native-vocabulary host lacks the tool", () => {
  const r = validateForHost(unit({ match: { tools: ["NotebookEdit"] } }), "demo", gemini, {});
  assert.equal(codes(r.verdicts, "tool-unsupported").length, 1);
});

test("tool-unsupported stays silent when the tool translates", () => {
  const r = validateForHost(unit({ match: { tools: ["Edit"] } }), "demo", gemini, {});
  assert.equal(codes(r.verdicts, "tool-unsupported").length, 0);
  assert.equal(r.matcher, "replace");
});

// --- matcher-invalid ----------------------------------------------------------

test("matcher-invalid fires on a pattern that does not compile", () => {
  const r = validateForHost(unit({ match: { pattern: "(unclosed" } }), "demo", zcode, {});
  assert.equal(codes(r.verdicts, "matcher-invalid").length, 1);
  assert.equal(isFatalCode("matcher-invalid"), true);
});

test("matcher-invalid stays silent on a compiling regex pattern", () => {
  const r = validateForHost(unit({ match: { pattern: "^(Bash|mcp__x__y)$" } }), "demo", zcode, {});
  assert.equal(codes(r.verdicts, "matcher-invalid").length, 0);
});

// --- matcher-untranslatable ---------------------------------------------------

test("matcher-untranslatable fires for a regex pattern on a native-name host", () => {
  const r = validateForHost(unit({ match: { pattern: "read_.*" } }), "demo", gemini, {});
  assert.equal(codes(r.verdicts, "matcher-untranslatable").length, 1);
});

test("matcher-untranslatable stays silent when the host matches general names", () => {
  const r = validateForHost(unit({ match: { pattern: "read_.*" } }), "demo", zcode, {});
  assert.equal(codes(r.verdicts, "matcher-untranslatable").length, 0);
  assert.equal(r.matcher, "read_.*");
});

// --- matcher-semantics (warning) ---------------------------------------------

test("matcher-semantics fires as a warning when the host regex kind differs", () => {
  const r = validateForHost(unit({ match: { pattern: "^(Bash)$" } }), "demo", zcode, {});
  const v = codes(r.verdicts, "matcher-semantics");
  assert.equal(v.length, 1);
  assert.equal(v[0].level, "warning");
});

test("matcher-semantics stays silent for list-form matchers and claude-kind hosts", () => {
  const a = validateForHost(unit({ match: { tools: ["Bash"] } }), "demo", zcode, {});
  const b = validateForHost(unit({ match: { pattern: "^(Bash)$" } }), "demo", codex, {});
  assert.equal(codes(a.verdicts, "matcher-semantics").length, 0);
  assert.equal(codes(b.verdicts, "matcher-semantics").length, 0);
});

// --- timeout-out-of-range -----------------------------------------------------

test("timeout-out-of-range fires outside the per-event limits", () => {
  const r = validateForHost(unit({ id: "demo/slow", event: "Interrupt", run: ["x"], timeoutMs: 10000 }), "demo", codex, {});
  assert.equal(codes(r.verdicts, "timeout-out-of-range").length, 1);
});

test("timeout-out-of-range stays silent inside the limits", () => {
  const r = validateForHost(unit({ id: "demo/fast", event: "Interrupt", run: ["x"], timeoutMs: 1000 }), "demo", codex, {});
  assert.equal(codes(r.verdicts, "timeout-out-of-range").length, 0);
});

// --- policy-unexpressible -----------------------------------------------------

test("policy-unexpressible fires when block is not expressible for the event", () => {
  const r = validateForHost(unit({ event: "Stop", onError: "block" }), "demo", zcode, {});
  assert.equal(codes(r.verdicts, "policy-unexpressible").length, 1);
  const g = validateForHost(unit({ event: "PreToolUse", onError: "block" }), "demo", gemini, {});
  assert.equal(codes(g.verdicts, "policy-unexpressible").length, 1, "host without a failure field cannot express block");
});

test("policy-unexpressible stays silent on a blockable event with a failure field", () => {
  const r = validateForHost(unit({ onError: "block" }), "demo", zcode, {});
  assert.equal(codes(r.verdicts, "policy-unexpressible").length, 0);
});

// --- capabilities and deprecation -------------------------------------------

test("required blocking is accepted only when the profile guarantees the event", () => {
  const ok = validateForHost(unit({ requires: { blocking: true } }), "demo", zcode, {});
  assert.equal(codes(ok.verdicts, "capability-unavailable").length, 0);

  const unknown = validateForHost(unit({ requires: { blocking: true } }), "demo", synthetic, {});
  const verdict = codes(unknown.verdicts, "capability-unavailable");
  assert.equal(verdict.length, 1);
  assert.equal(verdict[0].level, "error");
});

test("required cwd is accepted only when the profile declares a known source", () => {
  const ok = validateForHost(unit({ requires: { cwd: "known" } }), "demo", zcode, {});
  assert.equal(codes(ok.verdicts, "capability-unavailable").length, 0);

  const unknownProfile = {
    ...synthetic,
    capabilities: {
      ...synthetic.capabilities,
      cwd: { source: "unknown", required: true },
    },
  };
  const unknown = validateForHost(unit({ requires: { cwd: "known" } }), "demo", unknownProfile, {});
  assert.equal(codes(unknown.verdicts, "capability-unavailable").length, 1);
});

test("every general unit rejects a profile that omits the cwd capability", () => {
  const profile = { ...zcode, capabilities: undefined };
  const r = validateForHost(unit(), "demo", profile, {});
  const verdict = codes(r.verdicts, "capability-unavailable");
  assert.equal(verdict.length, 1);
  assert.match(verdict[0].message, /general protocol/);
});

test("deprecated metadata produces an informational verdict and remains effective", () => {
  const deprecated = {
    since: "1.2.0",
    removeAfter: "2.0.0",
    replacement: "demo/beta",
    message: "migrate before the next major release",
  };
  const r = validateForHost(unit({ deprecated }), "demo", zcode, {});
  const verdict = codes(r.verdicts, "deprecated");
  assert.equal(verdict.length, 1);
  assert.equal(verdict[0].level, "info");
  assert.match(verdict[0].message, /1\.2\.0/);
  assert.match(verdict[0].message, /demo\/beta/);
  assert.deepEqual(effectiveUnit(unit({ deprecated }), "zcode").deprecated, deprecated);
});

test("requires and deprecated reject unsupported shapes", () => {
  const verdicts = validateManifestShape({
    formatVersion: 1,
    provider: "demo",
    units: [
      unit({ requires: { blocking: "yes" } }),
      unit({ deprecated: { since: "v1" } }),
    ],
  });
  assert.ok(codes(verdicts, "schema-invalid").length >= 2);
});

// --- scope-unsupported --------------------------------------------------------

const synthetic = {
  profileVersion: 1,
  host: "synthetic",
  name: "Synthetic",
  events: {
    PreToolUse: { native: "pre_tool", target: "tool" },
    SessionStart: { native: "session_start", target: "source" },
  },
  matcher: { kind: "anchored-regex", toolNames: "native", invalidRegex: "skip-and-report" },
  tools: { Bash: "run_cmd", Edit: "patch" },
  capabilities: {
    blocking: { guarantee: "unknown", events: [] },
    cwd: { source: "envelope", required: true },
  },
  config: {
    carriers: { user: { path: "{home}/.synth/hooks.json", hooksPointer: "/hooks", envelope: "dedicated" } },
    layout: { family: "flat", eventsKey: null, requiredFlags: null, fileEnvelope: { required: { version: 1 }, allowed: [] } },
    entry: {
      type: null,
      exec: { form: "shell", commandKey: "cmd", quoting: { win32: "cmd", posix: "sh" } },
      timeout: { field: "timeoutMs", unit: "ms" },
      timeoutLimits: { defaultMs: 5000 },
      enable: null,
      failure: null,
      label: null,
      allowedKeys: ["cmd", "timeoutMs", "matcher"],
    },
  },
  runtime: {
    input: { fieldNames: "claude", eventNames: "native", toolNames: "native", nativeToolMap: { run_cmd: "Bash", patch: "Edit" } },
    output: {
      strict: false,
      hookEventName: "forbidden",
      additionalContext: "topLevel",
      permissionDecision: "topLevel",
      permissionDecisionValues: { allow: "allow", deny: "deny", ask: null },
      unsupportedAsk: "drop",
      updatedInput: "unsupported",
      permissionRequest: "unsupported",
      universal: { continue: false, stopReason: false, systemMessage: true, suppressOutput: false },
      block: "exit2",
      exit2: { blocks: ["PreToolUse"] },
      plainStdoutContext: [],
    },
  },
};

test("scope-unsupported fires when the host lacks the scope carrier", () => {
  const r = validateForHost(unit({ scope: "project" }), "demo", synthetic, {});
  assert.equal(codes(r.verdicts, "scope-unsupported").length, 1);
});

test("scope-unsupported stays silent when the carrier exists", () => {
  const r = validateForHost(unit({ scope: "project" }), "demo", zcode, {});
  assert.equal(codes(r.verdicts, "scope-unsupported").length, 0);
});

// --- placeholder-unknown ------------------------------------------------------

test("placeholder-unknown fires for placeholders outside the built-ins and anchors", () => {
  const r = validateForHost(unit({ run: ["{node}", "{skills-root}/x.mjs"] }), "demo", zcode, {});
  assert.equal(codes(r.verdicts, "placeholder-unknown").length, 1);
  const withAnchors = validateForHost(unit({ run: ["{node}", "{skills-root}/x.mjs"] }), "demo", zcode, {
    anchors: { "skills-root": "C:/s" },
  });
  assert.equal(codes(withAnchors.verdicts, "placeholder-unknown").length, 0);
});

test("placeholder-unknown stays silent for the four built-ins", () => {
  const r = validateForHost(unit({ run: ["{node}", "{provider}/a", "{project_dir}/b", "{home}/c"] }), "demo", zcode, {});
  assert.equal(codes(r.verdicts, "placeholder-unknown").length, 0);
});

// --- runtime-unmapped ---------------------------------------------------------

test("runtime-unmapped fires for general protocol on a host without a mapping", () => {
  const noRuntime = { ...synthetic, runtime: undefined };
  const r = validateForHost(unit(), "demo", noRuntime, {});
  assert.equal(codes(r.verdicts, "runtime-unmapped").length, 1);
});

test("runtime-unmapped stays silent with a mapping or native protocol", () => {
  const noRuntime = { ...synthetic, runtime: undefined };
  const a = validateForHost(unit({ protocol: "native" }), "demo", noRuntime, {});
  const b = validateForHost(unit(), "demo", codex, {});
  assert.equal(codes(a.verdicts, "runtime-unmapped").length, 0);
  assert.equal(codes(b.verdicts, "runtime-unmapped").length, 0);
});

// --- disabled -----------------------------------------------------------------

test("disabled fires as info and lands nothing", () => {
  const r = validateForHost(unit({ enabled: false }), "demo", zcode, {});
  const v = codes(r.verdicts, "disabled");
  assert.equal(v.length, 1);
  assert.equal(v[0].level, "info");
  const c = compileUnit(unit({ enabled: false }), "demo", zcode, CTX);
  assert.equal(c.entry, null);
});

test("disabled stays silent for enabled units", () => {
  const r = validateForHost(unit(), "demo", zcode, {});
  assert.equal(codes(r.verdicts, "disabled").length, 0);
});

// --- manifest-level behavior ---------------------------------------------------

test("one bad unit never hides another unit's verdicts", () => {
  const manifest = {
    formatVersion: 1,
    provider: "demo",
    units: [
      { id: "demo/bad", event: "Nope", run: ["{unknown}"] },
      { id: "demo/good", event: "PreToolUse", run: ["{node}", "{provider}/a.mjs"], match: { tools: ["Bash"] } },
    ],
  };
  const { verdicts, ok } = validateManifest(manifest, { profiles: [zcode] });
  assert.equal(ok, false);
  assert.ok(codes(verdicts, "event-unsupported").some((v) => v.unit === "demo/bad"));
  assert.equal(codes(verdicts, "event-unsupported").filter((v) => v.unit === "demo/good").length, 0);
});

test("isFatalCode marks the manifest-fatal trio plus the run-level lock-busy", () => {
  for (const code of ["schema-invalid", "duplicate-id", "matcher-invalid", "lock-busy"]) {
    assert.equal(isFatalCode(code), true);
  }
  for (const code of ["host-not-allowed", "event-unsupported", "tool-unsupported", "matcher-untranslatable", "matcher-semantics", "matcher-not-applicable", "timeout-out-of-range", "policy-unexpressible", "capability-unavailable", "deprecated", "scope-unsupported", "placeholder-unknown", "runtime-unmapped", "trust-required", "disabled", "write-refused", "install-conflict", "race"]) {
    assert.equal(isFatalCode(code), false);
  }
});

// --- no host names in the core modules -----------------------------------------

test("core lib modules never name hosts and never hard-code the patch alias row", () => {
  const libDir = join(dirname(fileURLToPath(import.meta.url)), "..", "lib");
  const sources = ["profile.js", "validate.js", "compile.js"].map((f) => readFileSync(join(libDir, f), "utf8"));
  for (const name of ["zcode", "codex", "claude", "copilot", "gemini", "kiro"]) {
    const re = new RegExp(name, "i");
    for (const src of sources) assert.equal(re.test(src), false, `host name "${name}" appeared in lib source`);
  }
  for (const src of sources) assert.equal(src.includes("Write|Edit|ApplyPatch"), false);
});

// --- new host by data only ------------------------------------------------------

test("a new host is served by data alone: validate, translate, render", () => {
  const r = validateForHost(unit({ match: { tools: ["Bash"] } }), "demo", synthetic, {});
  assert.equal(r.verdicts.filter((v) => v.level === "error").length, 0);
  assert.equal(r.matcher, "run_cmd");
  assert.equal(r.event, "PreToolUse");

  const bad = validateForHost(unit({ match: { pattern: "cmd_.*" } }), "demo", synthetic, {});
  assert.equal(codes(bad.verdicts, "matcher-untranslatable").length, 1, "native-name host refuses regex-form matchers");

  const c = compileUnit(unit({ id: "demo/shell", match: { tools: ["Bash", "Edit"] } }), "demo", synthetic, {
    ...CTX,
    platform: "linux",
  });
  assert.equal(c.verdicts.filter((v) => v.level === "error").length, 0);
  assert.equal(c.matcher, "run_cmd|patch");
  assert.deepEqual(Object.keys(c.entry).sort(), ["cmd", "timeoutMs"]);
  assert.match(c.entry.cmd, /demo\/shell/);
  assert.equal(c.entry.timeoutMs, 12000);

  const blockable = validateForHost(unit({ onError: "block" }), "demo", synthetic, {});
  assert.equal(codes(blockable.verdicts, "policy-unexpressible").length, 1, "no failure field on this host");

  const t = translateMatch({ pattern: "Bash|Edit" }, synthetic, "PreToolUse");
  assert.equal(t.matcher, "run_cmd|patch", "list-form matchers translate token by token");
});

test("effectiveUnit merges overrides for one host only", () => {
  const u = unit({
    timeoutMs: 5000,
    onError: "continue",
    overrides: { synthetic: { timeoutMs: 900, onError: "block" } },
  });
  const a = effectiveUnit(u, "zcode");
  const b = effectiveUnit(u, "synthetic");
  assert.equal(a.timeoutMs, 5000);
  assert.equal(a.onError, "continue");
  assert.equal(b.timeoutMs, 900);
  assert.equal(b.onError, "block");
  assert.equal(b.protocol, "general", "defaults are filled");
});
