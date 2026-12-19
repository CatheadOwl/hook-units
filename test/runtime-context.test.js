import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import { createRuntimeContext, serializeRuntimeContext, RUNTIME_CONTEXT_VERSION } from "../lib/sdk.js";
import { normalizeInput } from "../lib/runtime/normalize.js";
import { runShim } from "../lib/runtime/index.js";
import { loadProfile, makeUnit, makeStreams, hostEnv, outJson } from "./fixtures/runtime/helpers.mjs";

const cwd = path.resolve("/tmp", "hook-units-context").replace(/\\/g, "/");

test("createRuntimeContext builds a frozen, injectable v1 descriptor", () => {
  assert.equal(RUNTIME_CONTEXT_VERSION, 1);
  const context = createRuntimeContext({
    home: "D:/sdk-home",
    host: "identity-host",
    profiles: { host: "identity-host", source: "fixture" },
    registry: { path: "D:/sdk-home/registry.json", version: 1 },
    filesystem: { mode: "sandbox" },
    lock: { path: "D:/sdk-home/write.lock", held: true },
    clock: { source: "test", now: "2026-12-19T00:00:00Z" },
  });
  assert.equal(context.version, 1);
  assert.equal(context.home.path, "D:/sdk-home");
  assert.equal(context.profiles.source, "fixture");
  assert.equal(Object.isFrozen(context), true);
  assert.equal(Object.isFrozen(context.clock), true);
  assert.deepEqual(serializeRuntimeContext(context), context);
});

test("normalizeInput injects context, capabilities, and a content summary additively", () => {
  const profile = loadProfile("identity");
  const context = createRuntimeContext({ home: "D:/sdk-home", host: profile.host });
  const contentDigest = {
    algorithm: "sha256",
    manifest: `sha256:${"a".repeat(64)}`,
    provider: `sha256:${"b".repeat(64)}`,
    unit: `sha256:${"c".repeat(64)}`,
  };
  const envelope = normalizeInput(
    { hook_event_name: "PreToolUse", cwd },
    profile,
    makeUnit(),
    cwd,
    { context, contentDigest },
  );
  assert.equal(envelope.contractVersion, 1);
  assert.deepEqual(envelope.context, context);
  assert.deepEqual(envelope.capabilities, profile.capabilities);
  assert.deepEqual(envelope.contentDigest, contentDigest);
});

test("serializeRuntimeContext rejects an unsupported context version", () => {
  assert.throws(() => serializeRuntimeContext({ version: 2 }), /version must be 1/);
  assert.deepEqual(serializeRuntimeContext({ version: 1, custom: { mode: "test" } }), {
    version: 1,
    custom: { mode: "test" },
  });
});

test("runShim injects an explicit SDK context and registered unit digest into a provider", async () => {
  const profile = loadProfile("identity");
  const unit = makeUnit({ id: "context-provider/read", event: "PostToolUse", run: [
    process.execPath,
    "--input-type=module", "-e",
    "let s=''; for await (const c of process.stdin) s+=c; const e=JSON.parse(s); console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'PostToolUse',additionalContext:JSON.stringify({context:e.context,capabilities:e.capabilities,contentDigest:e.contentDigest})}}));",
  ] });
  const streams = makeStreams();
  const contentDigest = {
    algorithm: "sha256",
    manifest: `sha256:${"d".repeat(64)}`,
    provider: `sha256:${"e".repeat(64)}`,
    unit: `sha256:${"f".repeat(64)}`,
  };
  const context = createRuntimeContext({ home: "D:/injected-home", host: profile.host });
  const code = await runShim({
    host: profile.host,
    unitId: unit.id,
    profile,
    context,
    resolveUnit: async () => ({ unit, providerDir: "D:/provider", contentDigest }),
    stdin: JSON.stringify({ hook_event_name: "PostToolUse", cwd }),
    stdout: streams.stdout,
    stderr: streams.stderr,
    env: hostEnv(),
  });
  assert.equal(code, 0);
  const additional = JSON.parse(outJson(streams).hookSpecificOutput.additionalContext);
  assert.deepEqual(additional.context, context);
  assert.deepEqual(additional.capabilities, profile.capabilities);
  assert.deepEqual(additional.contentDigest, contentDigest);
});

test("runShim does not inject RuntimeContext by default", async () => {
  const profile = loadProfile("identity");
  const unit = makeUnit({ id: "context-provider/opt-in", event: "PostToolUse", run: [
    process.execPath,
    "--input-type=module", "-e",
    "let s=''; for await (const c of process.stdin) s+=c; const e=JSON.parse(s); console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'PostToolUse',additionalContext:String(Object.hasOwn(e,'context'))}}));",
  ] });
  const streams = makeStreams();
  const code = await runShim({
    host: profile.host,
    unitId: unit.id,
    profile,
    resolveUnit: async () => ({ unit, providerDir: "D:/provider" }),
    stdin: JSON.stringify({ hook_event_name: "PostToolUse", cwd }),
    stdout: streams.stdout,
    stderr: streams.stderr,
    env: hostEnv(),
  });
  assert.equal(code, 0);
  assert.equal(outJson(streams).hookSpecificOutput.additionalContext, "false");
});

