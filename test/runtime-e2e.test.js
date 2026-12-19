// End-to-end shim runs per dialect: output round-trips, exit codes, timeout
// with process-tree kill, native protocol passthrough. Providers are small
// inline node scripts; profiles and units are injected fixtures.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runShim } from "../lib/runtime/index.js";
import {
  loadProfile,
  makeUnit,
  resolverFor,
  makeStreams,
  outJson,
  hostEnv,
  provider,
  assertSchemaValid,
} from "./fixtures/runtime/helpers.mjs";

const OUTPUT_RELAY = "const out = process.env.OUT ?? ''; if (out) console.log(out);";

function shimOnce({ profile, unit, stdin, env, timeoutMs }) {
  const streams = makeStreams();
  const promise = runShim({
    host: profile.host,
    unitId: unit.id,
    profile,
    resolveUnit: resolverFor(unit),
    stdin: stdin ?? "{}",
    stdout: streams.stdout,
    stderr: streams.stderr,
    env: env ?? hostEnv(),
  });
  return { promise, streams };
}

const nativePreToolUse = (toolName, toolInput, extra = {}) => ({
  hook_event_name: "PreToolUse",
  session_id: "s",
  cwd: path.resolve("/tmp", "hook-units-proj").replace(/\\/g, "/"),
  tool_name: toolName,
  tool_input: toolInput,
  tool_use_id: "u",
  ...extra,
});

// --- nested-strict dialect (validated against the generated schemas) --------

test("nested-strict: deny decision passes through and validates against the generated schema", async () => {
  const profile = loadProfile("nested-strict");
  const unit = makeUnit({ id: "test-provider/deny", event: "PreToolUse", run: [process.execPath, "-e", OUTPUT_RELAY] });
  const providerOut = {
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "no shell for you" },
  };
  const { promise, streams } = shimOnce({
    profile,
    unit,
    stdin: JSON.stringify(nativePreToolUse("shell", { command: "rm -rf /" })),
    env: hostEnv({ OUT: JSON.stringify(providerOut) }),
  });
  assert.equal(await promise, 0);
  const emitted = outJson(streams);
  assert.deepEqual(emitted, providerOut);
  assertSchemaValid(emitted, "pre-tool-use");
  assert.equal(streams.err(), "");
});

test("nested-strict: allow decision passes through", async () => {
  const profile = loadProfile("nested-strict");
  const unit = makeUnit({ id: "test-provider/allow", event: "PreToolUse", run: [process.execPath, "-e", OUTPUT_RELAY] });
  const providerOut = {
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: "fine" },
  };
  const { promise, streams } = shimOnce({
    profile,
    unit,
    stdin: JSON.stringify(nativePreToolUse("shell", { command: "ls" })),
    env: hostEnv({ OUT: JSON.stringify(providerOut) }),
  });
  assert.equal(await promise, 0);
  assert.deepEqual(outJson(streams), providerOut);
  assertSchemaValid(outJson(streams), "pre-tool-use");
});

test("nested-strict: additionalContext on SessionStart and PostToolUse", async () => {
  const profile = loadProfile("nested-strict");
  for (const event of ["SessionStart", "PostToolUse"]) {
    const unit = makeUnit({ id: `test-provider/ctx-${event}`, event, run: [process.execPath, "-e", OUTPUT_RELAY] });
    const providerOut = { hookSpecificOutput: { hookEventName: event, additionalContext: "hello context" } };
    const { promise, streams } = shimOnce({
      profile,
      unit,
      stdin: JSON.stringify({ hook_event_name: event, session_id: "s", cwd: "D:/tmp/x" }),
      env: hostEnv({ OUT: JSON.stringify(providerOut) }),
    });
    assert.equal(await promise, 0, event);
    assert.deepEqual(outJson(streams), providerOut);
    assertSchemaValid(outJson(streams), event === "SessionStart" ? "session-start" : "post-tool-use");
  }
});

test("nested-strict: top-level decision block on Stop stays JSON", async () => {
  const profile = loadProfile("nested-strict");
  const unit = makeUnit({ id: "test-provider/stop-block", event: "Stop", run: [process.execPath, "-e", OUTPUT_RELAY] });
  const providerOut = { decision: "block", reason: "keep working" };
  const { promise, streams } = shimOnce({
    profile,
    unit,
    stdin: JSON.stringify({ hook_event_name: "Stop", session_id: "s", cwd: "D:/tmp/x" }),
    env: hostEnv({ OUT: JSON.stringify(providerOut) }),
  });
  assert.equal(await promise, 0);
  assert.deepEqual(outJson(streams), { decision: "block", reason: "keep working" });
  assertSchemaValid(outJson(streams), "stop");
});

test("nested-strict: updatedInput passes through", async () => {
  const profile = loadProfile("nested-strict");
  const unit = makeUnit({ id: "test-provider/rewrite", event: "PreToolUse", run: [process.execPath, "-e", OUTPUT_RELAY] });
  const providerOut = {
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { command: "echo safe" } },
  };
  const { promise, streams } = shimOnce({
    profile,
    unit,
    stdin: JSON.stringify(nativePreToolUse("shell", { command: "echo original" })),
    env: hostEnv({ OUT: JSON.stringify(providerOut) }),
  });
  assert.equal(await promise, 0);
  assert.deepEqual(outJson(streams), providerOut);
  assertSchemaValid(outJson(streams), "pre-tool-use");
});

test("nested-strict: PermissionRequest decision.behavior passes through", async () => {
  const profile = loadProfile("nested-strict");
  const unit = makeUnit({ id: "test-provider/perm", event: "PermissionRequest", run: [process.execPath, "-e", OUTPUT_RELAY] });
  const providerOut = {
    hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: "not allowed" } },
  };
  const { promise, streams } = shimOnce({
    profile,
    unit,
    stdin: JSON.stringify({ hook_event_name: "PermissionRequest", session_id: "s", cwd: "D:/tmp/x", tool_name: "shell", tool_input: {} }),
    env: hostEnv({ OUT: JSON.stringify(providerOut) }),
  });
  assert.equal(await promise, 0);
  assert.deepEqual(outJson(streams), providerOut);
  assertSchemaValid(outJson(streams), "permission-request");
});

test("nested-strict: universal fields pass through on SessionStart", async () => {
  const profile = loadProfile("nested-strict");
  const unit = makeUnit({ id: "test-provider/universal", event: "SessionStart", run: [process.execPath, "-e", OUTPUT_RELAY] });
  const providerOut = { continue: false, stopReason: "done for now", systemMessage: "note", suppressOutput: true };
  const { promise, streams } = shimOnce({
    profile,
    unit,
    stdin: JSON.stringify({ hook_event_name: "SessionStart", session_id: "s", cwd: "D:/tmp/x" }),
    env: hostEnv({ OUT: JSON.stringify(providerOut) }),
  });
  assert.equal(await promise, 0);
  assert.deepEqual(outJson(streams), providerOut);
  assertSchemaValid(outJson(streams), "session-start");
});

test("nested-strict: unknown key is dropped with a warning under strict", async () => {
  const profile = loadProfile("nested-strict");
  const unit = makeUnit({ id: "test-provider/unknown", event: "PreToolUse", run: [process.execPath, "-e", OUTPUT_RELAY] });
  const providerOut = {
    totally_unknown: { a: 1 },
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" },
  };
  const { promise, streams } = shimOnce({
    profile,
    unit,
    stdin: JSON.stringify(nativePreToolUse("shell", { command: "ls" })),
    env: hostEnv({ OUT: JSON.stringify(providerOut) }),
  });
  assert.equal(await promise, 0);
  const emitted = outJson(streams);
  assert.deepEqual(emitted, { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } });
  assert.match(streams.err(), /totally_unknown/);
  assertSchemaValid(emitted, "pre-tool-use");
});

test("nested-strict: plain stdout on PostToolUse is ignored with a stderr note, on SessionStart it passes through", async () => {
  const profile = loadProfile("nested-strict");
  const post = makeUnit({ id: "test-provider/plain-post", event: "PostToolUse", run: [process.execPath, "-e", "console.log('plain text here')"] });
  const postRun = shimOnce({ profile, unit: post, stdin: JSON.stringify({ hook_event_name: "PostToolUse", session_id: "s", cwd: "D:/tmp/x" }) });
  assert.equal(await postRun.promise, 0);
  // Runtime contract section 4: never upgraded to additionalContext, never dropped silently.
  assert.equal(postRun.streams.out(), "");
  assert.match(postRun.streams.err(), /\[hook-units\] plain stdout on PostToolUse is ignored/);

  const session = makeUnit({ id: "test-provider/plain-session", event: "SessionStart", run: [process.execPath, "-e", "console.log('raw context')"] });
  const sessionRun = shimOnce({ profile, unit: session, stdin: JSON.stringify({ hook_event_name: "SessionStart", session_id: "s", cwd: "D:/tmp/x" }) });
  assert.equal(await sessionRun.promise, 0);
  assert.equal(sessionRun.streams.out().trim(), "raw context");
});

test("nested-strict: provider exit 2 blocks on a listed event and becomes JSON on PostToolUse", async () => {
  const profile = loadProfile("nested-strict");
  const pre = makeUnit({ id: "test-provider/exit2-pre", event: "PreToolUse", run: [process.execPath, "-e", "console.error('policy violation'); process.exit(2)"] });
  const preRun = shimOnce({ profile, unit: pre, stdin: JSON.stringify(nativePreToolUse("shell", { command: "x" })) });
  assert.equal(await preRun.promise, 2);
  assert.match(preRun.streams.err(), /policy violation/);
  assert.equal(preRun.streams.out(), "");

  const post = makeUnit({ id: "test-provider/exit2-post", event: "PostToolUse", run: [process.execPath, "-e", "console.error('late'); process.exit(2)"] });
  const postRun = shimOnce({ profile, unit: post, stdin: JSON.stringify({ hook_event_name: "PostToolUse", session_id: "s", cwd: "D:/tmp/x" }) });
  assert.equal(await postRun.promise, 0);
  assert.deepEqual(outJson(postRun.streams), { decision: "block", reason: "late" });
  assertSchemaValid(outJson(postRun.streams), "post-tool-use");
});

// --- top-level dialect -------------------------------------------------------

test("top-level: permission decision and additionalContext move to the top level", async () => {
  const profile = loadProfile("top-level");
  const deny = makeUnit({ id: "test-provider/tl-deny", event: "PreToolUse", run: [process.execPath, "-e", OUTPUT_RELAY] });
  const denyRun = shimOnce({
    profile,
    unit: deny,
    stdin: JSON.stringify(nativePreToolUse("Bash", { command: "rm -rf /" })),
    env: hostEnv({
      OUT: JSON.stringify({
        hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "no" },
      }),
    }),
  });
  assert.equal(await denyRun.promise, 0);
  assert.deepEqual(outJson(denyRun.streams), { permissionDecision: "deny", permissionDecisionReason: "no" });
  assert.match(denyRun.streams.err(), /hookEventName/);

  for (const event of ["PostToolUse", "SessionStart"]) {
    const unit = makeUnit({ id: `test-provider/tl-ctx-${event}`, event, run: [process.execPath, "-e", OUTPUT_RELAY] });
    const run = shimOnce({
      profile,
      unit,
      stdin: JSON.stringify({ hook_event_name: event, session_id: "s", cwd: "D:/tmp/x" }),
      env: hostEnv({ OUT: JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: "ctx" } }) }),
    });
    assert.equal(await run.promise, 0, event);
    assert.deepEqual(outJson(run.streams), { additionalContext: "ctx" });
  }
});

test("top-level: updatedInput becomes modifiedArgs; PermissionRequest becomes behavior/message; block stays JSON", async () => {
  const profile = loadProfile("top-level");
  const rewrite = makeUnit({ id: "test-provider/tl-rewrite", event: "PreToolUse", run: [process.execPath, "-e", OUTPUT_RELAY] });
  const rewriteRun = shimOnce({
    profile,
    unit: rewrite,
    stdin: JSON.stringify(nativePreToolUse("Bash", { command: "x" })),
    env: hostEnv({ OUT: JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { command: "y" } } }) }),
  });
  assert.equal(await rewriteRun.promise, 0);
  assert.deepEqual(outJson(rewriteRun.streams), { modifiedArgs: { command: "y" } });

  const perm = makeUnit({ id: "test-provider/tl-perm", event: "PermissionRequest", run: [process.execPath, "-e", OUTPUT_RELAY] });
  const permRun = shimOnce({
    profile,
    unit: perm,
    stdin: JSON.stringify({ hook_event_name: "PermissionRequest", session_id: "s", cwd: "D:/tmp/x", tool_name: "Bash", tool_input: {} }),
    env: hostEnv({
      OUT: JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: "no" } } }),
    }),
  });
  assert.equal(await permRun.promise, 0);
  assert.deepEqual(outJson(permRun.streams), { behavior: "deny", message: "no" });

  const stop = makeUnit({ id: "test-provider/tl-stop", event: "Stop", run: [process.execPath, "-e", OUTPUT_RELAY] });
  const stopRun = shimOnce({
    profile,
    unit: stop,
    stdin: JSON.stringify({ hook_event_name: "Stop", session_id: "s", cwd: "D:/tmp/x" }),
    env: hostEnv({ OUT: JSON.stringify({ decision: "block", reason: "again" }) }),
  });
  assert.equal(await stopRun.promise, 0);
  assert.deepEqual(outJson(stopRun.streams), { decision: "block", reason: "again" });
});

test("top-level: unsupported universal fields are dropped with warnings; unknown keys kept when not strict", async () => {
  const profile = loadProfile("top-level");
  const unit = makeUnit({ id: "test-provider/tl-unknown", event: "PostToolUse", run: [process.execPath, "-e", OUTPUT_RELAY] });
  const providerOut = {
    systemMessage: "warn!",
    suppressOutput: true,
    odd_key: "keep me",
    hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "ctx" },
  };
  const run = shimOnce({
    profile,
    unit,
    stdin: JSON.stringify({ hook_event_name: "PostToolUse", session_id: "s", cwd: "D:/tmp/x" }),
    env: hostEnv({ OUT: JSON.stringify(providerOut) }),
  });
  assert.equal(await run.promise, 0);
  assert.deepEqual(outJson(run.streams), { additionalContext: "ctx", odd_key: "keep me" });
  assert.match(run.streams.err(), /systemMessage/);
  assert.match(run.streams.err(), /suppressOutput/);
  assert.doesNotMatch(run.streams.err(), /odd_key/);
});

// --- native-names dialect ----------------------------------------------------

test("native-names: deny and allow reach top-level decision; ask degrades per unsupportedAsk", async () => {
  const profile = loadProfile("native-names");
  const deny = makeUnit({ id: "test-provider/nn-deny", event: "PreToolUse", run: [process.execPath, "-e", OUTPUT_RELAY] });
  const denyRun = shimOnce({
    profile,
    unit: deny,
    stdin: JSON.stringify(nativePreToolUse("run_shell_command", { command: "rm -rf /" })),
    env: hostEnv({
      OUT: JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "no" } }),
    }),
  });
  assert.equal(await denyRun.promise, 0);
  // the provider supplied hookSpecificOutput, so the envelope is preserved with
  // the required native event name even though the decision itself moved to top level
  assert.deepEqual(outJson(denyRun.streams), {
    decision: "deny",
    reason: "no",
    hookSpecificOutput: { hookEventName: "BeforeTool" },
  });

  const allow = makeUnit({ id: "test-provider/nn-allow", event: "PreToolUse", run: [process.execPath, "-e", OUTPUT_RELAY] });
  const allowRun = shimOnce({
    profile,
    unit: allow,
    stdin: JSON.stringify(nativePreToolUse("run_shell_command", { command: "ls" })),
    env: hostEnv({
      OUT: JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } }),
    }),
  });
  assert.equal(await allowRun.promise, 0);
  assert.deepEqual(outJson(allowRun.streams), {
    decision: "allow",
    hookSpecificOutput: { hookEventName: "BeforeTool" },
  });

  const ask = makeUnit({ id: "test-provider/nn-ask", event: "PreToolUse", run: [process.execPath, "-e", OUTPUT_RELAY] });
  const askRun = shimOnce({
    profile,
    unit: ask,
    stdin: JSON.stringify(nativePreToolUse("run_shell_command", { command: "maybe" })),
    env: hostEnv({
      OUT: JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "unsure" } }),
    }),
  });
  assert.equal(await askRun.promise, 0);
  assert.deepEqual(outJson(askRun.streams), {
    decision: "deny",
    reason: "unsure",
    hookSpecificOutput: { hookEventName: "BeforeTool" },
  });
  assert.match(askRun.streams.err(), /ask/);
});

test("native-names: updatedInput lands in hookSpecificOutput.tool_input with the native event name", async () => {
  const profile = loadProfile("native-names");
  const unit = makeUnit({ id: "test-provider/nn-rewrite", event: "PreToolUse", run: [process.execPath, "-e", OUTPUT_RELAY] });
  const run = shimOnce({
    profile,
    unit,
    stdin: JSON.stringify(nativePreToolUse("run_shell_command", { command: "orig" })),
    env: hostEnv({
      OUT: JSON.stringify({
        hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { command: "merged" } },
      }),
    }),
  });
  assert.equal(await run.promise, 0);
  assert.deepEqual(outJson(run.streams), {
    decision: "allow",
    hookSpecificOutput: { hookEventName: "BeforeTool", tool_input: { command: "merged" } },
  });
});

test("native-names: additionalContext carries the native hookEventName; PermissionRequest unsupported", async () => {
  const profile = loadProfile("native-names");
  const post = makeUnit({ id: "test-provider/nn-post", event: "PostToolUse", run: [process.execPath, "-e", OUTPUT_RELAY] });
  const postRun = shimOnce({
    profile,
    unit: post,
    stdin: JSON.stringify({ hook_event_name: "AfterTool", session_id: "s", cwd: "D:/tmp/x", tool_name: "run_shell_command", tool_input: {} }),
    env: hostEnv({ OUT: JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "after" } }) }),
  });
  assert.equal(await postRun.promise, 0);
  assert.deepEqual(outJson(postRun.streams), { hookSpecificOutput: { hookEventName: "AfterTool", additionalContext: "after" } });

  const session = makeUnit({ id: "test-provider/nn-session", event: "SessionStart", run: [process.execPath, "-e", OUTPUT_RELAY] });
  const sessionRun = shimOnce({
    profile,
    unit: session,
    stdin: JSON.stringify({ hook_event_name: "SessionStart", session_id: "s", cwd: "D:/tmp/x" }),
    env: hostEnv({ OUT: JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "start" } }) }),
  });
  assert.equal(await sessionRun.promise, 0);
  assert.deepEqual(outJson(sessionRun.streams), { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "start" } });

  const perm = makeUnit({ id: "test-provider/nn-perm", event: "PermissionRequest", run: [process.execPath, "-e", OUTPUT_RELAY] });
  const permRun = shimOnce({
    profile,
    unit: perm,
    stdin: JSON.stringify({ hook_event_name: "PermissionRequest", session_id: "s", cwd: "D:/tmp/x", tool_name: "x", tool_input: {} }),
    env: hostEnv({
      OUT: JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: "no" } } }),
    }),
  });
  assert.equal(await permRun.promise, 0);
  // the decision is dropped as unsupported; the required event name is the only
  // thing left inside hookSpecificOutput because the provider supplied one
  assert.deepEqual(outJson(permRun.streams), { hookSpecificOutput: { hookEventName: "PermissionRequest" } });
  assert.match(permRun.streams.err(), /decision/);
});

test("native-names: exit 2 blocks BeforeTool and only warns on AfterTool", async () => {
  const profile = loadProfile("native-names");
  const pre = makeUnit({ id: "test-provider/nn-exit2-pre", event: "PreToolUse", run: [process.execPath, "-e", "console.error('denied'); process.exit(2)"] });
  const preRun = shimOnce({ profile, unit: pre, stdin: JSON.stringify(nativePreToolUse("run_shell_command", { command: "x" })) });
  assert.equal(await preRun.promise, 2);
  assert.equal(preRun.streams.out(), "");

  const post = makeUnit({ id: "test-provider/nn-exit2-post", event: "PostToolUse", run: [process.execPath, "-e", "console.error('note'); process.exit(2)"] });
  const postRun = shimOnce({ profile, unit: post, stdin: JSON.stringify({ hook_event_name: "AfterTool", session_id: "s", cwd: "D:/tmp/x" }) });
  assert.equal(await postRun.promise, 0);
  assert.equal(postRun.streams.out(), "");
  assert.match(postRun.streams.err(), /does not support blocking/);
});

test("native-names: provider decision block with block:exit2 turns into an exit-2 block", async () => {
  const profile = loadProfile("native-names");
  const unit = makeUnit({ id: "test-provider/nn-block", event: "PreToolUse", run: [process.execPath, "-e", OUTPUT_RELAY] });
  const run = shimOnce({
    profile,
    unit,
    stdin: JSON.stringify(nativePreToolUse("run_shell_command", { command: "x" })),
    env: hostEnv({ OUT: JSON.stringify({ decision: "block", reason: "redo it" }) }),
  });
  assert.equal(await run.promise, 2);
  assert.match(run.streams.err(), /redo it/);
  assert.equal(run.streams.out(), "");
});

// --- identity dialect --------------------------------------------------------

test("identity: provider output passes through unchanged; plain on SessionStart passes through", async () => {
  const profile = loadProfile("identity");
  const deny = makeUnit({ id: "test-provider/id-deny", event: "PreToolUse", run: [process.execPath, "-e", OUTPUT_RELAY] });
  const providerOut = {
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "because" },
  };
  const denyRun = shimOnce({
    profile,
    unit: deny,
    stdin: JSON.stringify(nativePreToolUse("Bash", { command: "x" })),
    env: hostEnv({ OUT: JSON.stringify(providerOut) }),
  });
  assert.equal(await denyRun.promise, 0);
  assert.deepEqual(outJson(denyRun.streams), providerOut);

  const plain = makeUnit({ id: "test-provider/id-plain", event: "SessionStart", run: [process.execPath, "-e", "console.log('ctx line')"] });
  const plainRun = shimOnce({ profile, unit: plain, stdin: JSON.stringify({ hook_event_name: "SessionStart", session_id: "s", cwd: "D:/tmp/x" }) });
  assert.equal(await plainRun.promise, 0);
  assert.equal(plainRun.streams.out().trim(), "ctx line");
});

test("identity: provider decision block on Stop passes through", async () => {
  const profile = loadProfile("identity");
  const unit = makeUnit({ id: "test-provider/id-stop", event: "Stop", run: [process.execPath, "-e", OUTPUT_RELAY] });
  const run = shimOnce({
    profile,
    unit,
    stdin: JSON.stringify({ hook_event_name: "Stop", session_id: "s", cwd: "D:/tmp/x" }),
    env: hostEnv({ OUT: JSON.stringify({ decision: "block", reason: "go on" }) }),
  });
  assert.equal(await run.promise, 0);
  assert.deepEqual(outJson(run.streams), { decision: "block", reason: "go on" });
});

// --- exit codes, failure handling, timeout ----------------------------------

test("provider exit 1: continue exits 0 with a stderr line, block exits 2", async () => {
  const profile = loadProfile("identity");
  const stdin = JSON.stringify(nativePreToolUse("Bash", { command: "x" }));
  const cont = makeUnit({ id: "test-provider/exit1-cont", event: "PreToolUse", run: [process.execPath, "-e", "process.exit(1)"] });
  const contRun = shimOnce({ profile, unit: cont, stdin });
  assert.equal(await contRun.promise, 0);
  assert.match(contRun.streams.err(), /\[hook-units\]/);
  assert.equal(contRun.streams.out(), "");

  const block = makeUnit({ id: "test-provider/exit1-block", event: "PreToolUse", run: [process.execPath, "-e", "process.exit(1)"], onError: "block" });
  const blockRun = shimOnce({ profile, unit: block, stdin });
  assert.equal(await blockRun.promise, 2);
  assert.match(blockRun.streams.err(), /provider failed/);
});

test("provider crash and unspawnable command: failure with continue, block with onError block", async () => {
  const profile = loadProfile("identity");
  const stdin = JSON.stringify(nativePreToolUse("Bash", { command: "x" }));
  const crash = makeUnit({ id: "test-provider/crash", event: "PreToolUse", run: [process.execPath, "-e", "throw new Error('boom')"] });
  const crashRun = shimOnce({ profile, unit: crash, stdin });
  assert.equal(await crashRun.promise, 0);
  assert.match(crashRun.streams.err(), /provider failed/);

  const missing = makeUnit({ id: "test-provider/missing", event: "PreToolUse", run: ["definitely-not-an-executable-xyz", "--version"] });
  const missingRun = shimOnce({ profile, unit: missing, stdin });
  assert.equal(await missingRun.promise, 0);
  assert.match(missingRun.streams.err(), /could not be launched/);

  const missingBlock = makeUnit({
    id: "test-provider/missing-block",
    event: "PreToolUse",
    run: ["definitely-not-an-executable-xyz", "--version"],
    onError: "block",
  });
  const missingBlockRun = shimOnce({ profile, unit: missingBlock, stdin });
  assert.equal(await missingBlockRun.promise, 2);
});

test("timeout kills the provider tree; the spawned grandchild is gone afterwards", async (t) => {
  const profile = loadProfile("identity");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hook-units-tree-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const pidFile = path.join(dir, "grandchild.pid");
  const unit = makeUnit({
    id: "test-provider/hold",
    event: "PostToolUse",
    run: [process.execPath, provider("hold-with-child.mjs"), pidFile],
    // Generous: the provider must get to spawn its grandchild before the
    // deadline even on a loaded machine; the kill itself is what is asserted.
    timeoutMs: 2500,
  });
  const run = shimOnce({ profile, unit, stdin: JSON.stringify({ hook_event_name: "PostToolUse", session_id: "s", cwd: dir }) });
  const code = await run.promise;
  assert.equal(code, 0);
  assert.match(run.streams.err(), /timed out/);

  const grandchildPid = Number(fs.readFileSync(pidFile, "utf8").trim());
  assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
  let gone = false;
  for (let waited = 0; waited < 4000; waited += 100) {
    try {
      process.kill(grandchildPid, 0);
    } catch {
      gone = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(gone, `grandchild ${grandchildPid} is still alive after the timeout kill`);
});

test("timeout with onError block exits 2", async () => {
  const profile = loadProfile("identity");
  const unit = makeUnit({
    id: "test-provider/hold-block",
    event: "PreToolUse",
    run: [process.execPath, "-e", "setTimeout(() => {}, 60000)"],
    timeoutMs: 400,
    onError: "block",
  });
  const run = shimOnce({ profile, unit, stdin: JSON.stringify(nativePreToolUse("Bash", { command: "x" })) });
  assert.equal(await run.promise, 2);
  assert.match(run.streams.err(), /timed out/);
});

test(".cmd provider runs through the cmd.exe wrapper on Windows", { skip: process.platform !== "win32" }, async () => {
  const profile = loadProfile("identity");
  const unit = makeUnit({ id: "test-provider/cmd", event: "PreToolUse", run: [provider("echo-fixed.cmd")] });
  const run = shimOnce({ profile, unit, stdin: JSON.stringify(nativePreToolUse("Bash", { command: "x" })) });
  assert.equal(await run.promise, 0);
  assert.deepEqual(outJson(run.streams), {
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", permissionDecisionReason: "cmd wrapper path" },
  });
});

// --- protocol: native --------------------------------------------------------

test("native protocol forwards stdin, stdout, stderr and the exit code unchanged", async () => {
  const profile = loadProfile("identity");
  const unit = makeUnit({
    id: "test-provider/native",
    event: "PostToolUse",
    protocol: "native",
    run: [process.execPath, provider("stdin-echo.mjs")],
  });
  const raw = JSON.stringify({ completely: "native", payload: true });
  const run = shimOnce({ profile, unit, stdin: raw, env: hostEnv({ ECHO_EXIT: "3", ECHO_STDERR: "native-err" }) });
  assert.equal(await run.promise, 3);
  assert.equal(run.streams.out().trim(), raw);
  assert.match(run.streams.err(), /native-err/);
});

test("native protocol timeout is still applied", async () => {
  const profile = loadProfile("identity");
  const unit = makeUnit({
    id: "test-provider/native-timeout",
    event: "PostToolUse",
    protocol: "native",
    run: [process.execPath, "-e", "setTimeout(() => {}, 60000)"],
    timeoutMs: 300,
  });
  const run = shimOnce({ profile, unit, stdin: "{}" });
  assert.equal(await run.promise, 0);
  assert.match(run.streams.err(), /timed out/);
});

// --- misc shim guarantees ----------------------------------------------------

test("unknown unit id is a reported failure naming the id", async () => {
  const streams = makeStreams();
  const code = await runShim({
    host: "identity-host",
    unitId: "ghost/missing-unit",
    profile: loadProfile("identity"),
    resolveUnit: async () => null,
    stdin: "{}",
    stdout: streams.stdout,
    stderr: streams.stderr,
    env: hostEnv(),
  });
  // CLI spec §5: no unit means no onError to translate by. Exit 1 is neither a
  // pass (0) nor a block (2): the host applies the landed entry's own policy.
  assert.equal(code, 1);
  assert.equal(streams.out(), "");
  assert.match(streams.err(), /missing-unit/);
});

test("a resolver that throws before the unit is known is a reported failure, not a pass", async () => {
  const streams = makeStreams();
  const code = await runShim({
    host: "identity-host",
    unitId: "ghost/corrupt-registry",
    profile: loadProfile("identity"),
    resolveUnit: async () => {
      throw new Error("registry is not valid JSON");
    },
    stdin: "{}",
    stdout: streams.stdout,
    stderr: streams.stderr,
    env: hostEnv(),
  });
  assert.equal(code, 1);
  assert.equal(streams.out(), "");
  assert.match(streams.err(), /^\[hook-units\] internal error: registry is not valid JSON/);
});

test("unresolvable placeholder fails naming the placeholder", async () => {
  const profile = loadProfile("identity");
  const unit = makeUnit({ id: "test-provider/placeholder", event: "PreToolUse", run: [process.execPath, "-e", "0", "{bogus-anchor}"] });
  const run = shimOnce({ profile, unit, stdin: JSON.stringify(nativePreToolUse("Bash", { command: "x" })) });
  assert.equal(await run.promise, 0);
  assert.match(run.streams.err(), /bogus-anchor/);
});

test("{provider} placeholder expands from resolveUnit", async () => {
  const profile = loadProfile("identity");
  const unit = makeUnit({
    id: "test-provider/provider-ph",
    event: "PreToolUse",
    run: [process.execPath, "-e", OUTPUT_RELAY, "{provider}"],
  });
  const run = shimOnce({
    profile,
    unit,
    stdin: JSON.stringify(nativePreToolUse("Bash", { command: "x" })),
    env: hostEnv({ OUT: JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } }) }),
  });
  assert.equal(await run.promise, 0);
  assert.deepEqual(outJson(run.streams), { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } });
  assert.ok(!/placeholder/.test(run.streams.err()));
});

test("run placeholders expand: {project_dir} prefers the host's CLAUDE_PROJECT_DIR, {home}, {cwd}, {project}", async (t) => {
  const profile = loadProfile("identity");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hook-units-ph-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const unit = makeUnit({
    id: "test-provider/placeholders",
    event: "PreToolUse",
    run: [
      process.execPath,
      "-e",
      "console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: JSON.stringify(process.argv.slice(1)) } }))",
      "{project_dir}",
      "{home}",
      "{cwd}",
      "{project}",
    ],
  });
  const run = shimOnce({
    profile,
    unit,
    stdin: JSON.stringify({ hook_event_name: "PreToolUse", session_id: "s", cwd: dir, tool_name: "Bash", tool_input: {} }),
    env: hostEnv({ CLAUDE_PROJECT_DIR: "D:/custom-project" }),
  });
  assert.equal(await run.promise, 0);
  const emitted = outJson(run.streams);
  const [projectDir, home, cwd, project] = JSON.parse(emitted.hookSpecificOutput.permissionDecisionReason);
  assert.equal(projectDir, "D:/custom-project");
  assert.equal(home, os.homedir());
  assert.equal(cwd, dir);
  assert.equal(project, dir);
});

test("hookEventName mismatch is a failure", async () => {
  const profile = loadProfile("identity");
  const unit = makeUnit({ id: "test-provider/mismatch", event: "PostToolUse", run: [process.execPath, "-e", OUTPUT_RELAY] });
  const run = shimOnce({
    profile,
    unit,
    stdin: JSON.stringify({ hook_event_name: "PostToolUse", session_id: "s", cwd: "D:/tmp/x" }),
    env: hostEnv({ OUT: JSON.stringify({ hookSpecificOutput: { hookEventName: "Stop", additionalContext: "x" } }) }),
  });
  assert.equal(await run.promise, 0);
  assert.equal(run.streams.out(), "");
  assert.match(run.streams.err(), /hookEventName/);
});

test("invalid JSON on host stdin is a failure", async () => {
  const profile = loadProfile("identity");
  const unit = makeUnit({ id: "test-provider/badjson", event: "PreToolUse", run: [process.execPath, "-e", "0"] });
  const run = shimOnce({ profile, unit, stdin: "not json {{" });
  assert.equal(await run.promise, 0);
  assert.match(run.streams.err(), /not valid JSON/);
});

test("required cwd fails closed instead of falling back to process.cwd", async () => {
  const profile = loadProfile("identity");
  const unit = makeUnit({
    id: "test-provider/known-cwd",
    event: "PreToolUse",
    requires: { cwd: "known" },
    run: [process.execPath, "-e", "console.log('provider should not run')"],
  });
  const run = shimOnce({
    profile,
    unit,
    stdin: JSON.stringify({ hook_event_name: "PreToolUse", session_id: "s" }),
  });
  assert.equal(await run.promise, 0);
  assert.equal(run.streams.out(), "");
  assert.match(run.streams.err(), /unknown-cwd/);
});

test("every general unit fails closed when cwd is missing", async () => {
  const profile = loadProfile("identity");
  const unit = makeUnit({
    id: "test-provider/general-cwd",
    event: "PreToolUse",
    run: [process.execPath, "-e", "console.log('provider should not run')"],
  });
  const run = shimOnce({ profile, unit, stdin: JSON.stringify({ hook_event_name: "PreToolUse", session_id: "s" }) });
  assert.equal(await run.promise, 0);
  assert.equal(run.streams.out(), "");
  assert.match(run.streams.err(), /unknown-cwd/);
});

test("guaranteed CLAUDE_PROJECT_DIR is present and never overrides the host's own value", async (t) => {
  const profile = loadProfile("identity");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hook-units-env-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const unit = makeUnit({ id: "test-provider/env", event: "PostToolUse", run: [process.execPath, provider("env-report.mjs")] });
  const stdin = JSON.stringify({ hook_event_name: "PostToolUse", session_id: "s", cwd: dir });

  const withHostValue = shimOnce({ profile, unit, stdin, env: hostEnv({ CLAUDE_PROJECT_DIR: "D:/custom-project" }) });
  assert.equal(await withHostValue.promise, 0);
  const hostValueCtx = outJson(withHostValue.streams).hookSpecificOutput.additionalContext;
  assert.match(hostValueCtx, /CLAUDE_PROJECT_DIR=D:\/custom-project/);
  assert.match(hostValueCtx, new RegExp(`HOOK_UNITS_CWD=${dir.replace(/\\/g, "\\\\")}`));
  assert.match(hostValueCtx, /HOOK_UNITS_HOST=identity-host/);
  assert.match(hostValueCtx, /HOOK_UNITS_UNIT_ID=test-provider\/env/);

  const withoutHostValue = shimOnce({ profile, unit, stdin, env: hostEnv() });
  assert.equal(await withoutHostValue.promise, 0);
  const fallbackCtx = outJson(withoutHostValue.streams).hookSpecificOutput.additionalContext;
  assert.match(fallbackCtx, new RegExp(`CLAUDE_PROJECT_DIR=${dir.replace(/\\/g, "\\\\")}`));
});

test("provider stdout beyond 10 MiB is capped and does not break the shim", async () => {
  const profile = loadProfile("identity");
  const unit = makeUnit({
    id: "test-provider/flood",
    event: "SessionStart",
    run: [process.execPath, "-e", "console.log('x'.repeat(11 * 1024 * 1024))"],
  });
  const run = shimOnce({ profile, unit, stdin: JSON.stringify({ hook_event_name: "SessionStart", session_id: "s", cwd: "D:/tmp/x" }) });
  const code = await run.promise;
  assert.equal(code, 0);
  const emitted = run.streams.out();
  assert.ok(emitted.length > 0);
  assert.ok(emitted.length <= 10 * 1024 * 1024 + 2, `captured stdout is ${emitted.length} bytes`);
});

test("provider exit 0 with empty stdout yields no output and exit 0", async () => {
  const profile = loadProfile("identity");
  const unit = makeUnit({ id: "test-provider/silent", event: "PreToolUse", run: [process.execPath, "-e", ""] });
  const run = shimOnce({ profile, unit, stdin: JSON.stringify(nativePreToolUse("Bash", { command: "x" })) });
  assert.equal(await run.promise, 0);
  assert.equal(run.streams.out(), "");
  assert.equal(run.streams.err(), "");
});

test("provider stdout that is not a JSON object on PostToolUse is ignored with a stderr note", async () => {
  const profile = loadProfile("identity");
  const unit = makeUnit({ id: "test-provider/notjson", event: "PostToolUse", run: [process.execPath, "-e", "console.log('just text')"] });
  const run = shimOnce({ profile, unit, stdin: JSON.stringify({ hook_event_name: "PostToolUse", session_id: "s", cwd: "D:/tmp/x" }) });
  assert.equal(await run.promise, 0);
  assert.equal(run.streams.out(), "");
  assert.match(run.streams.err(), /\[hook-units\] plain stdout on PostToolUse is ignored/);
});
