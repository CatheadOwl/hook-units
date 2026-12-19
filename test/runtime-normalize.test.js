// Normalization vectors per host dialect (host-profile spec §4) and patch
// parsing. Payloads follow the documented example shapes of each host.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { normalizeInput } from "../lib/runtime/normalize.js";
import { parsePatch, patchToolName } from "../lib/runtime/patch.js";
import { loadProfile, makeUnit } from "./fixtures/runtime/helpers.mjs";

const CWD = path.resolve("/tmp", "hook-units-proj").replace(/\\/g, "/");
const abs = (relative) => path.resolve(CWD, relative).replace(/\\/g, "/");

test("parsePatch parses add/update/move/delete headers into operations", () => {
  const text = [
    "*** Begin Patch",
    "*** Add File: notes/a.md",
    "+hello",
    "*** Update File: src/b.ts",
    "@@",
    "-old",
    "+new",
    "*** Move to: src/c.ts",
    "*** Delete File: docs/old.md",
    "*** End Patch",
  ].join("\n");
  assert.deepEqual(parsePatch(text, CWD), [
    { kind: "write", path: abs("notes/a.md") },
    { kind: "move", from: abs("src/b.ts"), to: abs("src/c.ts") },
    { kind: "delete", path: abs("docs/old.md") },
  ]);
});

test("parsePatch handles CRLF line endings and multiple adds", () => {
  const text = "*** Begin Patch\r\n*** Add File: one.txt\r\n+a\r\n*** Add File: two.txt\r\n+b\r\n*** End Patch";
  const operations = parsePatch(text, CWD);
  assert.deepEqual(operations, [
    { kind: "write", path: abs("one.txt") },
    { kind: "write", path: abs("two.txt") },
  ]);
  assert.equal(patchToolName(operations), "Write");
});

test("parsePatch throws on text without a recognizable header", () => {
  assert.throws(() => parsePatch("hello world", CWD), /no recognizable header/);
  assert.throws(() => parsePatch("*** Begin Patch\n*** Move to: x\n*** End Patch", CWD), /preceding/);
});

test("parsePatch keeps absolute paths as given", () => {
  const absolute = abs("keep.txt");
  assert.deepEqual(parsePatch(`*** Begin Patch\n*** Delete File: ${absolute}\n*** End Patch`, CWD), [
    { kind: "delete", path: absolute },
  ]);
});

test("patchToolName: any non-write operation yields Edit", () => {
  assert.equal(patchToolName([{ kind: "write", path: "a" }]), "Write");
  assert.equal(patchToolName([{ kind: "write", path: "a" }, { kind: "delete", path: "b" }]), "Edit");
});

test("identity dialect: native payload passes through and gains tool_profile plus host", () => {
  const profile = loadProfile("identity");
  const unit = makeUnit({ event: "PreToolUse" });
  const toolInput = { command: "npm test", description: "Run test suite" };
  const native = {
    session_id: "s1",
    transcript_path: "/tmp/transcript.jsonl",
    cwd: CWD,
    permission_mode: "default",
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: toolInput,
    tool_use_id: "toolu_1",
  };
  const envelope = normalizeInput(native, profile, unit, CWD);
  assert.deepEqual(envelope, {
    contractVersion: 1,
    session_id: "s1",
    transcript_path: "/tmp/transcript.jsonl",
    cwd: CWD,
    permission_mode: "default",
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: toolInput,
    tool_use_id: "toolu_1",
    tool_profile: { name: "shell", input: { command: "npm test" } },
    host: { id: "identity-host", event: "PreToolUse", tool_name: "Bash", tool_input: toolInput },
  });
});

test("identity dialect: Write yields one file.modify write operation with an absolute path", () => {
  const profile = loadProfile("identity");
  const unit = makeUnit({ event: "PreToolUse" });
  const native = {
    hook_event_name: "PreToolUse",
    cwd: CWD,
    tool_name: "Write",
    tool_input: { file_path: abs("out.txt"), content: "hi" },
    tool_use_id: "toolu_2",
  };
  const envelope = normalizeInput(native, profile, unit, CWD);
  assert.equal(envelope.tool_name, "Write");
  assert.deepEqual(envelope.tool_profile, {
    name: "file.modify",
    input: { operations: [{ kind: "write", path: abs("out.txt") }] },
  });
  assert.deepEqual(envelope.host, { id: "identity-host", event: "PreToolUse", tool_name: "Write", tool_input: native.tool_input });
});

test("nested-strict dialect: multi-file patch becomes Edit with file.modify operations", () => {
  const profile = loadProfile("nested-strict");
  const unit = makeUnit({ event: "PreToolUse" });
  const patchText = [
    "*** Begin Patch",
    "*** Add File: notes/a.md",
    "+hello",
    "*** Update File: src/b.ts",
    "@@",
    "-old",
    "+new",
    "*** Move to: src/c.ts",
    "*** Delete File: docs/old.md",
    "*** End Patch",
  ].join("\n");
  const native = {
    hook_event_name: "PreToolUse",
    turn_id: "turn-9",
    cwd: CWD,
    tool_name: "apply_patch",
    tool_input: { command: patchText },
    tool_use_id: "u-2",
    model: "gpt-5.1",
    permission_mode: "default",
  };
  const envelope = normalizeInput(native, profile, unit, CWD);
  assert.equal(envelope.hook_event_name, "PreToolUse");
  assert.equal(envelope.tool_name, "Edit");
  assert.deepEqual(envelope.tool_profile, {
    name: "file.modify",
    input: { operations: [
      { kind: "write", path: abs("notes/a.md") },
      { kind: "move", from: abs("src/b.ts"), to: abs("src/c.ts") },
      { kind: "delete", path: abs("docs/old.md") },
    ] },
  });
  // native tool_input is kept as is
  assert.deepEqual(envelope.tool_input, { command: patchText });
  // native extras preserved
  assert.equal(envelope.turn_id, "turn-9");
  assert.equal(envelope.model, "gpt-5.1");
  assert.deepEqual(envelope.host, {
    id: "nested-strict-host",
    event: "PreToolUse",
    tool_name: "apply_patch",
    tool_input: { command: patchText },
  });
});

test("nested-strict dialect: shell tool maps through nativeToolMap", () => {
  const profile = loadProfile("nested-strict");
  const unit = makeUnit({ event: "PreToolUse" });
  const native = {
    hook_event_name: "PreToolUse",
    cwd: CWD,
    tool_name: "shell",
    tool_input: { command: "rg todo" },
    tool_use_id: "u-3",
  };
  const envelope = normalizeInput(native, profile, unit, CWD);
  assert.equal(envelope.tool_name, "Bash");
  assert.deepEqual(envelope.tool_profile, { name: "shell", input: { command: "rg todo" } });
  assert.equal(envelope.host.tool_name, "shell");
});

test("native-names dialect: native event and tool names map to general", () => {
  const profile = loadProfile("native-names");
  const unit = makeUnit({ event: "PreToolUse" });
  const native = {
    hook_event_name: "BeforeTool",
    session_id: "g1",
    cwd: CWD,
    timestamp: "2026-12-14T00:00:00Z",
    tool_name: "run_shell_command",
    tool_input: { command: "ls -la" },
  };
  const envelope = normalizeInput(native, profile, unit, CWD);
  assert.equal(envelope.hook_event_name, "PreToolUse");
  assert.equal(envelope.tool_name, "Bash");
  assert.deepEqual(envelope.tool_profile, { name: "shell", input: { command: "ls -la" } });
  assert.equal(envelope.timestamp, "2026-12-14T00:00:00Z");
  assert.deepEqual(envelope.host, {
    id: "native-names-host",
    event: "BeforeTool",
    tool_name: "run_shell_command",
    tool_input: { command: "ls -la" },
  });
});

test("native-names dialect: write_file maps to Write with an absolute operation path", () => {
  const profile = loadProfile("native-names");
  const unit = makeUnit({ event: "PreToolUse" });
  const native = {
    hook_event_name: "BeforeTool",
    cwd: CWD,
    tool_name: "write_file",
    tool_input: { file_path: "src/new.txt", content: "x" },
  };
  const envelope = normalizeInput(native, profile, unit, CWD);
  assert.equal(envelope.tool_name, "Write");
  assert.deepEqual(envelope.tool_profile, {
    name: "file.modify",
    input: { operations: [{ kind: "write", path: abs("src/new.txt") }] },
  });
});

test("native-names dialect: unmapped MCP tool passes through and gains the mcp profile", () => {
  const profile = loadProfile("native-names");
  const unit = makeUnit({ event: "PreToolUse" });
  const native = {
    hook_event_name: "BeforeTool",
    cwd: CWD,
    tool_name: "mcp_server_tool",
    tool_input: { query: "x" },
  };
  const envelope = normalizeInput(native, profile, unit, CWD);
  assert.equal(envelope.tool_name, "mcp_server_tool");
  assert.deepEqual(envelope.tool_profile, { name: "mcp", input: { name: "mcp_server_tool", arguments: { query: "x" } } });
});

test("top-level dialect: snake_case payload with general tool names passes through", () => {
  const profile = loadProfile("top-level");
  const unit = makeUnit({ event: "PreToolUse" });
  const native = {
    hook_event_name: "PreToolUse",
    session_id: "c1",
    timestamp: "2026-12-14T00:00:00Z",
    cwd: CWD,
    tool_name: "Bash",
    tool_input: { command: "git status" },
  };
  const envelope = normalizeInput(native, profile, unit, CWD);
  assert.equal(envelope.hook_event_name, "PreToolUse");
  assert.equal(envelope.tool_name, "Bash");
  assert.deepEqual(envelope.tool_profile, { name: "shell", input: { command: "git status" } });
  assert.deepEqual(envelope.host, {
    id: "top-level-host",
    event: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command: "git status" },
  });
});

test("camel dialect: camelCase payload renames fields and maps runtime tool names", () => {
  const profile = loadProfile("camel");
  const unit = makeUnit({ event: "PreToolUse" });
  const toolArgs = { file_path: "notes/new.md", content: "hi" };
  const native = {
    sessionId: "c2",
    timestamp: 1765000000000,
    cwd: CWD,
    toolName: "create",
    toolArgs,
  };
  const envelope = normalizeInput(native, profile, unit, CWD);
  // no event name in the payload: the unit's event fills in
  assert.equal(envelope.hook_event_name, "PreToolUse");
  assert.equal(envelope.session_id, "c2");
  assert.equal(envelope.tool_name, "Write");
  assert.deepEqual(envelope.tool_input, toolArgs);
  assert.equal(envelope.timestamp, 1765000000000);
  assert.deepEqual(envelope.tool_profile, {
    name: "file.modify",
    input: { operations: [{ kind: "write", path: abs("notes/new.md") }] },
  });
  assert.deepEqual(envelope.host, {
    id: "camel-host",
    event: "PreToolUse",
    tool_name: "create",
    tool_input: toolArgs,
  });
});

test("camel dialect: edit tool maps to Edit; unmapped names pass through without a profile", () => {
  const profile = loadProfile("camel");
  const unit = makeUnit({ event: "PreToolUse" });
  const edit = normalizeInput(
    { sessionId: "c3", cwd: CWD, toolName: "edit", toolArgs: { file_path: "src/a.ts", old_string: "a", new_string: "b" } },
    profile,
    unit,
    CWD
  );
  assert.equal(edit.tool_name, "Edit");
  assert.deepEqual(edit.tool_profile, {
    name: "file.modify",
    input: { operations: [{ kind: "edit", path: abs("src/a.ts") }] },
  });
  const unknown = normalizeInput(
    { sessionId: "c4", cwd: CWD, toolName: "custom_runtime_tool", toolArgs: { anything: 1 } },
    profile,
    unit,
    CWD
  );
  assert.equal(unknown.tool_name, "custom_runtime_tool");
  assert.equal(unknown.tool_profile, undefined);
});

test("null native payload yields a minimal envelope anchored on the unit's event", () => {
  const profile = loadProfile("identity");
  const unit = makeUnit({ event: "SessionStart" });
  const envelope = normalizeInput(null, profile, unit, CWD);
  assert.deepEqual(envelope, { contractVersion: 1, hook_event_name: "SessionStart", host: { id: "identity-host", event: "SessionStart" } });
});

test("normalization declares the contract version and copies host capabilities", () => {
  const profile = {
    ...loadProfile("identity"),
    capabilities: {
      blocking: { guarantee: "guaranteed", events: ["PreToolUse"] },
      cwd: { source: "envelope", required: true },
    },
  };
  const envelope = normalizeInput({ cwd: CWD, hook_event_name: "PreToolUse" }, profile, makeUnit(), CWD);
  assert.equal(envelope.contractVersion, 1);
  assert.deepEqual(envelope.capabilities, profile.capabilities);
});

test("normalization rejects an unknown cwd instead of guessing process.cwd", () => {
  const profile = loadProfile("identity");
  assert.throws(
    () => normalizeInput({ hook_event_name: "PreToolUse" }, profile, makeUnit(), ""),
    /unknown-cwd/,
  );
});
