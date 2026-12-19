// Runtime shim invariants: no host names in lib/runtime, guaranteed
// environment, measured shim overhead, and conditional runs against the real
// profiles/*.json when the configuration side has landed.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { runShim } from "../lib/runtime/index.js";
import { IO_CAP_BYTES } from "../lib/runtime/provider.js";
import { classifyResult, translateStructured } from "../lib/runtime/translate.js";
import {
  repoRoot,
  runtimeDir,
  loadProfile,
  makeUnit,
  resolverFor,
  makeStreams,
  outJson,
  hostEnv,
} from "./fixtures/runtime/helpers.mjs";

const OUTPUT_RELAY = "const out = process.env.OUT ?? ''; if (out) console.log(out);";

function shimOnce({ profile, unit, stdin, env }) {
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

test("lib/runtime sources name no host (the guaranteed project-dir variable aside)", () => {
  const files = fs.readdirSync(runtimeDir).filter((name) => name.endsWith(".js"));
  assert.ok(files.length >= 5, `expected the runtime modules, found: ${files.join(", ")}`);
  for (const file of files) {
    const text = fs.readFileSync(path.join(runtimeDir, file), "utf8");
    const stripped = text.replaceAll("CLAUDE_PROJECT_DIR", "");
    assert.ok(
      !/(zcode|codex|claude|copilot|gemini|kiro)/i.test(stripped),
      `${file} mentions a host name (the guaranteed env var is the only allowed occurrence)`
    );
  }
});

test("provider captured output is bounded at 10 MiB per stream", () => {
  assert.equal(IO_CAP_BYTES, 10 * 1024 * 1024);
});

test("classifyResult sorts results by exit code and output shape", () => {
  assert.deepEqual(classifyResult({ exit: 0, stdout: "", stderr: "" }), { kind: "none" });
  assert.deepEqual(classifyResult({ exit: 0, stdout: '  {"a": 1}\n', stderr: "" }), { kind: "structured", json: { a: 1 } });
  const plain = classifyResult({ exit: 0, stdout: "hello\n", stderr: "" });
  assert.equal(plain.kind, "plain");
  assert.equal(plain.text, "hello\n");
  const block = classifyResult({ exit: 2, stdout: "", stderr: "  nope\n" });
  assert.equal(block.kind, "block");
  assert.equal(block.reason, "nope");
  assert.equal(classifyResult({ exit: 2, stdout: "", stderr: "" }).reason, "provider blocked without a reason (exit code 2)");
  assert.equal(classifyResult({ exit: 1, stdout: "", stderr: "" }).kind, "failure");
  assert.equal(classifyResult({ exit: null, stdout: "", stderr: "", timedOut: true }).kind, "failure");
  assert.match(classifyResult({ exit: null, stdout: "", stderr: "", spawnError: "ENOENT" }).reason, /ENOENT/);
  // a JSON array or scalar is not a structured result
  assert.equal(classifyResult({ exit: 0, stdout: "[1]\n", stderr: "" }).kind, "plain");
});

const translateProfile = (output) => ({ host: "t", events: {}, runtime: { input: {}, output } });
const translateUnit = (overrides = {}) => ({ id: "t/u", event: "PreToolUse", onError: "continue", ...overrides });

test("translateStructured drops unsupported placements with warnings", () => {
  const warnings = [];
  const profile = translateProfile({
    strict: true,
    hookEventName: "required",
    additionalContext: "hookSpecificOutput",
    permissionDecision: "unsupported",
    updatedInput: "unsupported",
    permissionRequest: "unsupported",
    universal: {},
    block: "json",
    exit2: { blocks: [] },
    plainStdoutContext: [],
  });
  const json = {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: "r",
      updatedInput: { a: 1 },
      decision: { behavior: "deny" },
    },
  };
  const result = translateStructured(json, profile, translateUnit(), warnings);
  assert.deepEqual(JSON.parse(result.stdout), { hookSpecificOutput: { hookEventName: "PreToolUse" } });
  assert.equal(warnings.filter((w) => /permissionDecision/.test(w)).length >= 1, true);
  assert.equal(warnings.filter((w) => /updatedInput/.test(w)).length >= 1, true);
  assert.equal(warnings.filter((w) => /decision/.test(w)).length >= 1, true);
});

test("translateStructured copies fields the universal knob does not mention", () => {
  const warnings = [];
  const profile = translateProfile({
    strict: true,
    hookEventName: "required",
    additionalContext: "hookSpecificOutput",
    permissionDecision: "hookSpecificOutput",
    updatedInput: "unsupported",
    permissionRequest: "unsupported",
    // universal absent: every field counts as supported
    block: "json",
    exit2: { blocks: [] },
    plainStdoutContext: [],
  });
  const json = { continue: false, stopReason: "s", systemMessage: "m", suppressOutput: true };
  const result = translateStructured(json, profile, translateUnit({ event: "Stop" }), warnings);
  assert.deepEqual(JSON.parse(result.stdout), json);
  assert.deepEqual(warnings, []);
});

test("translateStructured turns decision block into exit 2 when block knob is exit2", () => {
  const warnings = [];
  const profile = translateProfile({
    strict: true,
    hookEventName: "required",
    additionalContext: "hookSpecificOutput",
    permissionDecision: "hookSpecificOutput",
    updatedInput: "unsupported",
    permissionRequest: "unsupported",
    universal: {},
    block: "exit2",
    exit2: { blocks: ["Stop"] },
    plainStdoutContext: [],
  });
  const result = translateStructured({ decision: "block", reason: "redo" }, profile, translateUnit({ event: "Stop" }), warnings);
  assert.deepEqual(result, { stdout: "", stderr: "redo", exit: 2 });
});

test("translateStructured: permissionDecision topLevel:decision lands in top-level decision and reason", () => {
  const output = {
    strict: true,
    hookEventName: "required",
    additionalContext: "hookSpecificOutput",
    permissionDecision: "topLevel:decision",
    permissionDecisionValues: { allow: "allow", deny: "deny", ask: null },
    unsupportedAsk: "deny",
    updatedInput: "unsupported",
    permissionRequest: "unsupported",
    universal: {},
    block: "exit2",
    exit2: { blocks: ["PreToolUse"] },
    plainStdoutContext: [],
  };
  const profile = translateProfile({ ...output });
  const event = translateUnit({ event: "PreToolUse" });

  const denyWarnings = [];
  const deny = translateStructured(
    { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "no" } },
    profile,
    event,
    denyWarnings
  );
  assert.deepEqual(JSON.parse(deny.stdout), { decision: "deny", reason: "no", hookSpecificOutput: { hookEventName: "PreToolUse" } });
  assert.deepEqual(denyWarnings, []);

  const allowWarnings = [];
  const allow = translateStructured(
    { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } },
    profile,
    event,
    allowWarnings
  );
  assert.deepEqual(JSON.parse(allow.stdout), { decision: "allow", hookSpecificOutput: { hookEventName: "PreToolUse" } });
  assert.deepEqual(allowWarnings, []);

  const askWarnings = [];
  const ask = translateStructured(
    { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "maybe" } },
    profile,
    event,
    askWarnings
  );
  assert.deepEqual(JSON.parse(ask.stdout), { decision: "deny", reason: "maybe", hookSpecificOutput: { hookEventName: "PreToolUse" } });
  assert.equal(askWarnings.length, 1);
  assert.match(askWarnings[0], /ask/);
  assert.match(askWarnings[0], /unsupportedAsk/);
});

test("shim overhead stays under 400 ms median over 20 warm runs", async (t) => {
  const profile = loadProfile("identity");
  const unit = makeUnit({ id: "bench/bench", event: "SessionStart", run: [process.execPath, "-e", ""] });
  const options = {
    host: profile.host,
    unitId: unit.id,
    profile,
    resolveUnit: resolverFor(unit),
    stdin: JSON.stringify({ hook_event_name: "SessionStart", session_id: "s" }),
    env: hostEnv(),
  };
  for (let warm = 0; warm < 3; warm += 1) {
    const streams = makeStreams();
    await runShim({ ...options, stdout: streams.stdout, stderr: streams.stderr });
  }
  const samples = [];
  for (let run = 0; run < 20; run += 1) {
    const streams = makeStreams();
    const started = Date.now();
    await runShim({ ...options, stdout: streams.stdout, stderr: streams.stderr });
    samples.push(Date.now() - started);
  }
  samples.sort((a, b) => a - b);
  const median = samples[Math.floor(samples.length / 2)];
  t.diagnostic(`shim overhead median over 20 warm runs: ${median} ms; samples: ${samples.join(", ")}`);
  // A regression guard, not a benchmark: the idle median on the reference
  // machine is about 110 ms (decision 0004) and a loaded machine can double
  // it. Four hundred milliseconds still catches an order-of-magnitude slip.
  assert.ok(median < 400, `median overhead ${median} ms is not under 400 ms`);
});

// --- conditional: run the dialect round-trips against the real profiles -------

const realProfilesDir = path.join(repoRoot, "profiles");
if (fs.existsSync(realProfilesDir)) {
  const realProfileFiles = fs.readdirSync(realProfilesDir).filter((name) => name.endsWith(".json"));
  for (const file of realProfileFiles) {
    test(`real profile ${file}: structured deny round-trip and knob sanity`, async () => {
      const profile = JSON.parse(fs.readFileSync(path.join(realProfilesDir, file), "utf8"));
      const runtime = profile.runtime ?? {};
      assert.ok(runtime.input && runtime.output, `${file} has no runtime mapping`);
      const unit = makeUnit({ id: "test-provider/real-deny", event: "PreToolUse", run: [process.execPath, "-e", OUTPUT_RELAY] });
      const providerOut = {
        hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "real profile check" },
      };
      const streams = makeStreams();
      const code = await runShim({
        host: profile.host,
        unitId: unit.id,
        profile,
        resolveUnit: resolverFor(unit),
        stdin: JSON.stringify({ hook_event_name: "PreToolUse", session_id: "s", cwd: process.cwd(), tool_name: "x", tool_input: {} }),
        stdout: streams.stdout,
        stderr: streams.stderr,
        env: hostEnv({ OUT: JSON.stringify(providerOut) }),
      });
      assert.equal(code, 0);
      const emitted = JSON.parse(streams.out());
      assert.ok(emitted && typeof emitted === "object" && !Array.isArray(emitted));
      const events = profile.events ?? {};
      const nativePreToolUse = events.PreToolUse?.native ?? "PreToolUse";
      const hso = emitted.hookSpecificOutput ?? {};
      if (runtime.output.hookEventName === "required") {
        assert.ok("hookSpecificOutput" in emitted, "required hookEventName but no hookSpecificOutput");
        assert.equal(hso.hookEventName, nativePreToolUse);
      }
      if (runtime.output.hookEventName === "forbidden") {
        assert.ok(!("hookSpecificOutput" in emitted), "forbidden hookEventName but hookSpecificOutput present");
      }
      const decision = hso.permissionDecision ?? emitted.permissionDecision ?? emitted.decision;
      if (runtime.output.permissionDecision !== "unsupported" && (runtime.output.permissionDecisionValues?.deny ?? "deny") !== null) {
        assert.equal(decision, runtime.output.permissionDecisionValues?.deny ?? "deny");
      }
      if (profile.host === "gemini-cli") {
        // gemini-cli carries permissionDecision: "topLevel:decision": the decision
        // and the reason must land on the top-level keys it reads
        assert.equal(emitted.decision, "deny");
        assert.equal(emitted.reason, "real profile check");
        assert.ok(!("permissionDecision" in emitted), "gemini-cli must not emit top-level permissionDecision");
        assert.ok(!("permissionDecisionReason" in emitted), "gemini-cli must not emit top-level permissionDecisionReason");
      }
      if (runtime.output.strict) {
        const placed = new Set([
          "continue", "stopReason", "systemMessage", "suppressOutput", "decision", "reason",
          "hookSpecificOutput", "permissionDecision", "permissionDecisionReason", "additionalContext",
          "modifiedArgs", "behavior", "message",
        ]);
        for (const key of Object.keys(emitted)) assert.ok(placed.has(key), `strict profile ${file}: unexpected key "${key}"`);
      }

      // allow round-trip: the pre-tool decision must land on the knob's placement
      const allowUnit = makeUnit({ id: "test-provider/real-allow", event: "PreToolUse", run: [process.execPath, "-e", OUTPUT_RELAY] });
      const allowProviderOut = {
        hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" },
      };
      const allowStreams = makeStreams();
      const allowCode = await runShim({
        host: profile.host,
        unitId: allowUnit.id,
        profile,
        resolveUnit: resolverFor(allowUnit),
        stdin: JSON.stringify({ hook_event_name: "PreToolUse", session_id: "s", cwd: process.cwd(), tool_name: "x", tool_input: {} }),
        stdout: allowStreams.stdout,
        stderr: allowStreams.stderr,
        env: hostEnv({ OUT: JSON.stringify(allowProviderOut) }),
      });
      assert.equal(allowCode, 0);
      const allowEmitted = JSON.parse(allowStreams.out());
      const allowKnob = runtime.output.permissionDecision;
      const allowMapped = runtime.output.permissionDecisionValues?.allow ?? "allow";
      if (allowKnob === "hookSpecificOutput") {
        assert.equal((allowEmitted.hookSpecificOutput ?? {}).permissionDecision, allowMapped);
      } else if (allowKnob === "topLevel") {
        assert.equal(allowEmitted.permissionDecision, allowMapped);
      } else if (allowKnob === "topLevel:decision") {
        assert.equal(allowEmitted.decision, allowMapped);
        assert.ok(!("permissionDecision" in allowEmitted), "topLevel:decision must not emit permissionDecision");
      } else {
        assert.ok(!("permissionDecision" in (allowEmitted.hookSpecificOutput ?? {})) && !("permissionDecision" in allowEmitted));
        assert.match(allowStreams.err(), /permissionDecision/);
      }
    });
  }
}
