// Independent first-round verification (verifier-written; not part of the
// project's own suite contract). Covers:
//   D1/D3  runtime round-trips through runShim for copilot, gemini-cli and
//          codex, with envelope assertions on the provider side
//   D2     codex translated outputs validated with Ajv 2020 against the
//          official generated schemas in test/fixtures/runtime/codex-schema
//   D4/D5  exec through the real CLI on all five hosts; never-throws probes
//   E      a made-up host served by an in-memory profile alone
// Every spawn points HOOK_UNITS_HOME / HOOK_UNITS_USER_HOME at fresh temporary
// directories (asserted under os.tmpdir() before anything runs).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

import { runShim } from "../lib/runtime/index.js";
import { loadProfile } from "../lib/profile.js";
import { validateForHost } from "../lib/validate.js";
import { compileUnit, parseOwnEntry } from "../lib/compile.js";
import { normalizeInput } from "../lib/runtime/normalize.js";
import { tempHome } from "./helpers/temp-home.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(repoRoot, "bin", "cli.js");
const codexSchemaDir = path.join(repoRoot, "test", "fixtures", "runtime", "codex-schema");

// A provider implementing the general contract: dumps its stdin + selected env
// to a file, then emits the decision form named by --case.
function writeProvider(dir) {
  const file = path.join(dir, "verify-provider.mjs");
  fs.writeFileSync(
    file,
    `import fs from "node:fs";
const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
const out = arg("--out");
const kase = arg("--case");
let raw = "";
process.stdin.on("data", (c) => { raw += c; });
process.stdin.on("end", () => {
  fs.writeFileSync(out, JSON.stringify({ stdin: JSON.parse(raw || "null"), env: {
    host: process.env.HOOK_UNITS_HOST, unit: process.env.HOOK_UNITS_UNIT_ID,
    cwd: process.env.HOOK_UNITS_CWD, projectDir: process.env.CLAUDE_PROJECT_DIR } }));
  const forms = {
    deny: () => console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "blocked by verify" } })),
    allow: () => console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } })),
    ask: () => console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: "maybe" } })),
    context: () => console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "verify ctx" } })),
    update: () => console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { command: "ls -la" } } })),
    blockExit2: () => { process.stderr.write("verify block reason\\n"); process.exit(2); },
    blockJson: () => console.log(JSON.stringify({ decision: "block", reason: "verify block reason" })),
    universal: () => console.log(JSON.stringify({ continue: false, stopReason: "stopping", systemMessage: "note", suppressOutput: true, decision: "block", reason: "verify block reason" })),
  };
  (forms[kase] ?? (() => {}))();
});
`
  );
  return file;
}

function streams() {
  const out = [];
  const err = [];
  return {
    stdout: { write: (c) => out.push(c) },
    stderr: { write: (c) => err.push(c) },
    out: () => out.join(""),
    err: () => err.join(""),
  };
}

function shimUnit(event, kase, provider, dump) {
  return {
    id: "verify/round-trip",
    event,
    run: [process.execPath, provider, "--case", kase, "--out", dump],
    timeoutMs: 10000,
    onError: "continue",
    protocol: "general",
  };
}

async function runCase(profile, host, event, kase, nativeStdin, provider, dump) {
  const unit = shimUnit(event, kase, provider, dump);
  const io = streams();
  const exit = await runShim({
    host,
    unitId: "verify/round-trip",
    profile,
    resolveUnit: async () => ({ unit, providerDir: path.dirname(provider) }),
    stdin: typeof nativeStdin === "string" ? nativeStdin : JSON.stringify(nativeStdin),
    stdout: io.stdout,
    stderr: io.stderr,
    // a real host hands the hook a full environment; the provider child needs it
    env: { ...process.env, CLAUDE_PROJECT_DIR: undefined },
  });
  let json = null;
  if (io.out().trim() !== "") json = JSON.parse(io.out().trim());
  return { exit, json, stdout: io.out(), stderr: io.err() };
}

// ---------- D1/D2/D3: in-process round-trips ----------
test("D1 copilot: the five output forms and the envelope", async () => {
  const profile = loadProfile("copilot");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hu-verify-copilot-"));
  try {
    const provider = writeProvider(dir);
    const dump = path.join(dir, "dump.json");

    const native = {
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "rm -rf /" },
      session_id: "s1",
      cwd: "D:/tmp",
    };
    // PreToolUse deny -> top-level permissionDecision + reason.
    let r = await runCase(profile, "copilot", "PreToolUse", "deny", native, provider, dump);
    assert.equal(r.exit, 0);
    assert.deepEqual(r.json, { permissionDecision: "deny", permissionDecisionReason: "blocked by verify" });
    assert.match(r.stderr, /\[hook-units\] .*hookEventName/);
    const received = JSON.parse(fs.readFileSync(dump, "utf8"));
    assert.equal(received.stdin.hook_event_name, "PreToolUse");
    assert.equal(received.stdin.tool_name, "Bash");
    assert.deepEqual(received.stdin.host, {
      id: "copilot",
      event: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "rm -rf /" },
    });
    assert.equal(received.env.host, "copilot");
    assert.equal(received.env.unit, "verify/round-trip");

    // PreToolUse allow
    r = await runCase(profile, "copilot", "PreToolUse", "allow", native, provider, dump);
    assert.equal(r.exit, 0);
    assert.deepEqual(r.json, { permissionDecision: "allow" });

    // PostToolUse additionalContext -> top level
    r = await runCase(profile, "copilot", "PostToolUse", "context", { ...native, hook_event_name: "PostToolUse" }, provider, dump);
    assert.equal(r.exit, 0);
    assert.deepEqual(r.json, { additionalContext: "verify ctx" });

    // Stop block via exit 2 + stderr: Stop is not in copilot exit2.blocks, so
    // the JSON block form is used instead
    r = await runCase(profile, "copilot", "Stop", "blockExit2", { hook_event_name: "Stop" }, provider, dump);
    assert.equal(r.exit, 0);
    assert.deepEqual(r.json, { decision: "block", reason: "verify block reason" });

    // PreToolUse updatedInput -> top-level modifiedArgs
    r = await runCase(profile, "copilot", "PreToolUse", "update", native, provider, dump);
    assert.equal(r.exit, 0);
    assert.deepEqual(r.json, { modifiedArgs: { command: "ls -la" } });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("D1 gemini-cli: dialect mapping and native names", async () => {
  const profile = loadProfile("gemini-cli");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hu-verify-gemini-"));
  try {
    const provider = writeProvider(dir);
    const dump = path.join(dir, "dump.json");
    const native = {
      hook_event_name: "BeforeTool",
      tool_name: "run_shell_command",
      tool_input: { command: "ls" },
      session_id: "s2",
      cwd: "D:/tmp",
    };
    // PreToolUse deny -> top-level decision/reason.
    // the provider-supplied hookSpecificOutput keeps a translated event-name-only
    // object after its decision keys are placed top-level (tolerated on this
    // non-strict host; recorded as an observation in the verification note)
    let r = await runCase(profile, "gemini-cli", "PreToolUse", "deny", native, provider, dump);
    assert.equal(r.exit, 0);
    assert.deepEqual(r.json, {
      decision: "deny",
      reason: "blocked by verify",
      hookSpecificOutput: { hookEventName: "BeforeTool" },
    });
    const received = JSON.parse(fs.readFileSync(dump, "utf8"));
    // envelope: native names translated to general (BeforeTool -> PreToolUse, run_shell_command -> Bash)
    assert.equal(received.stdin.hook_event_name, "PreToolUse");
    assert.equal(received.stdin.tool_name, "Bash");
    // the gemini profile declares no profileTools, so no tool_profile is generated
    // (runtime contract: omitted when the category cannot be determined)
    assert.equal(received.stdin.tool_profile, undefined);
    assert.deepEqual(received.stdin.host, {
      id: "gemini-cli",
      event: "BeforeTool",
      tool_name: "run_shell_command",
      tool_input: { command: "ls" },
    });

    // PreToolUse allow (event-name-only hso remnant as above)
    r = await runCase(profile, "gemini-cli", "PreToolUse", "allow", native, provider, dump);
    assert.deepEqual(r.json, { decision: "allow", hookSpecificOutput: { hookEventName: "BeforeTool" } });

    // PostToolUse additionalContext -> hookSpecificOutput with the native event name
    r = await runCase(profile, "gemini-cli", "PostToolUse", "context", { ...native, hook_event_name: "AfterTool" }, provider, dump);
    assert.equal(r.exit, 0);
    assert.deepEqual(r.json, { hookSpecificOutput: { hookEventName: "AfterTool", additionalContext: "verify ctx" } });

    // Stop block: exit 2 blocks on Stop (AfterAgent) per the profile
    r = await runCase(profile, "gemini-cli", "Stop", "blockExit2", { hook_event_name: "AfterAgent" }, provider, dump);
    assert.equal(r.exit, 2);
    assert.equal(r.json, null);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /verify block reason/);

    // PreToolUse updatedInput -> hookSpecificOutput.tool_input (merge semantics host-side)
    r = await runCase(profile, "gemini-cli", "PreToolUse", "update", native, provider, dump);
    assert.deepEqual(r.json, { hookSpecificOutput: { hookEventName: "BeforeTool", tool_input: { command: "ls -la" } } });

    // ask degrades to deny per unsupportedAsk, with a warning
    r = await runCase(profile, "gemini-cli", "PreToolUse", "ask", native, provider, dump);
    assert.deepEqual(r.json, { decision: "deny", reason: "maybe", hookSpecificOutput: { hookEventName: "BeforeTool" } });
    assert.match(r.stderr, /ask.*unsupported/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Ajv 2020 against the official generated codex schemas (my own check; the
// project's suite uses a hand-written properties check instead). The fixture
// schemas declare draft-07 in $schema; Ajv2020 ignores that keyword, and the
// schemas use no draft-07-only constructs, so the 2020-12 compilation is sound.
import Ajv2020 from "ajv/dist/2020.js";
const ajv = new Ajv2020({ strict: false, allErrors: true });
const schemaCache = new Map();
function codexSchemaValidator(event) {
  if (!schemaCache.has(event)) {
    const file = path.join(codexSchemaDir, `${event}.command.output.schema.json`);
    const schema = JSON.parse(fs.readFileSync(file, "utf8"));
    delete schema.$schema; // draft-07 marker; Ajv2020 refuses the foreign key and the schema uses no draft-07-only construct
    schemaCache.set(event, ajv.compile(schema));
  }
  return schemaCache.get(event);
}

test("D1+D2 codex: translated outputs pass the official generated schemas (Ajv 2020)", async () => {
  const profile = loadProfile("codex");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hu-verify-codex-"));
  try {
    const provider = writeProvider(dir);
    const dump = path.join(dir, "dump.json");
    const native = {
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "rm -rf /" },
      session_id: "s3",
      cwd: "D:/tmp",
    };
    const cases = [
      [
        "PreToolUse",
        "deny",
        "pre-tool-use",
        (j) =>
          assert.deepEqual(j, {
            hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "blocked by verify" },
          }),
      ],
      ["PreToolUse", "allow", "pre-tool-use", (j) => assert.deepEqual(j, { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } })],
      [
        "PreToolUse",
        "update",
        "pre-tool-use",
        (j) => assert.deepEqual(j, { hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { command: "ls -la" } } }),
      ],
      ["PostToolUse", "context", "post-tool-use", (j) => assert.deepEqual(j, { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "verify ctx" } })],
      ["Stop", "blockJson", "stop", (j) => assert.deepEqual(j, { decision: "block", reason: "verify block reason" })],
      [
        "Stop",
        "universal",
        "stop",
        (j) => {
          // universal fields pass through; suppressOutput unsupported -> dropped with a warning
          assert.deepEqual(j, { continue: false, stopReason: "stopping", systemMessage: "note", decision: "block", reason: "verify block reason" });
          assert.match(lastStderr, /\[hook-units\] universal field "suppressOutput"/);
        },
      ],
    ];
    let lastStderr = "";
    for (const [event, kase, schemaEvent, checkJson] of cases) {
      const r = await runCase(
        profile,
        "codex",
        event,
        kase,
        event === "PreToolUse" ? native : { ...native, hook_event_name: event, tool_name: "Bash" },
        provider,
        dump
      );
      lastStderr = r.stderr;
      assert.equal(r.exit, 0, `${event}/${kase} exit; stderr=${r.stderr}`);
      checkJson(r.json);
      const validate = codexSchemaValidator(schemaEvent);
      const valid = validate(r.json);
      assert.ok(valid, `${event}/${kase} schema: ${JSON.stringify(validate.errors)}`);
    }
    // envelope on the provider side
    const received = JSON.parse(fs.readFileSync(dump, "utf8"));
    assert.equal(received.stdin.host.id, "codex");
    assert.equal(received.stdin.tool_profile.name, "shell");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("D3 codex apply_patch multi-file payload normalizes to Edit with file.modify operations", () => {
  const profile = loadProfile("codex");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hu-verify-patch-"));
  try {
    const cwd = path.join(dir, "proj").split(path.sep).join("/");
    fs.mkdirSync(cwd, { recursive: true });
    const patch = [
      "*** Begin Patch",
      "*** Add File: a.txt",
      "+hello",
      "*** Update File: b.txt",
      "*** Move to: c.txt",
      "@@",
      "-old",
      "+new",
      "*** Delete File: d.txt",
      "*** End Patch",
    ].join("\n");
    const envelope = normalizeInput(
      { hook_event_name: "PreToolUse", tool_name: "apply_patch", tool_input: { command: patch }, cwd, session_id: "s4" },
      profile,
      { event: "PreToolUse", id: "verify/patch" },
      cwd
    );
    assert.equal(envelope.tool_name, "Edit");
    assert.deepEqual(envelope.tool_profile.input.operations, [
      { kind: "write", path: `${cwd}/a.txt` },
      { kind: "move", from: `${cwd}/b.txt`, to: `${cwd}/c.txt` },
      { kind: "delete", path: `${cwd}/d.txt` },
    ]);
    assert.equal(envelope.host.tool_name, "apply_patch");
    assert.equal(envelope.hook_event_name, "PreToolUse");
    // an all-new patch reports Write instead
    const envelopeAdd = normalizeInput(
      { hook_event_name: "PreToolUse", tool_name: "apply_patch", tool_input: { command: "*** Add File: x.txt\n+1" }, cwd, session_id: "s4" },
      profile,
      { event: "PreToolUse", id: "verify/patch" },
      cwd
    );
    assert.equal(envelopeAdd.tool_name, "Write");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- D4/D5: through the real executable ----------
const FIVE_HOSTS = ["claude-code", "codex", "copilot", "gemini-cli", "zcode"];

function cli(env, args, input = "") {
  const overrides = { HOOK_UNITS_HOME: env.home, HOOK_UNITS_USER_HOME: env.userHome };
  for (const value of Object.values(overrides)) {
    const norm = path.resolve(value).toLowerCase();
    const tmp = path.resolve(os.tmpdir()).toLowerCase();
    assert.ok(norm === tmp || norm.startsWith(tmp + path.sep), `safety: ${value} not under tmpdir`);
  }
  const child = spawnSync(process.execPath, [CLI, ...args], {
    env: { ...process.env, ...overrides },
    input,
    encoding: "utf8",
    timeout: 120000,
  });
  return { code: child.status, stdout: child.stdout ?? "", stderr: child.stderr ?? "" };
}

function hashTree(files) {
  const h = (p) => {
    try {
      return createHash("sha256").update(fs.readFileSync(p)).digest("hex");
    } catch {
      return "<missing>";
    }
  };
  return files.map(h).join("|");
}

test("D4 exec on all five hosts after a real apply: parseable host-shaped output, nothing written", async (t) => {
  const { home, userHome, root } = tempHome(t, "d4");
  const dir = root;
  const provider = writeProvider(dir);
  const dump = path.join(dir, "dump.json");
  const manifest = path.join(dir, "five-hosts.json");
  fs.writeFileSync(
    manifest,
    JSON.stringify(
      {
        formatVersion: 1,
        provider: "verify-five",
        units: [
          {
            id: "verify-five/post-tool-use",
            event: "PostToolUse",
            run: [process.execPath, provider, "--case", "context", "--out", dump],
            timeoutMs: 5000,
          },
        ],
      },
      null,
      2
    ) + "\n"
  );
  const applied = cli({ home, userHome }, ["apply", manifest, ...FIVE_HOSTS.flatMap((h) => ["--host", h]), "--json"]);
  assert.equal(applied.code, 0, `apply failed: ${applied.stdout} ${applied.stderr}`);

  const carriers = [
    path.join(userHome, ".claude", "settings.json"),
    path.join(userHome, ".codex", "hooks.json"),
    path.join(userHome, ".copilot", "hooks", "hook-units.json"),
    path.join(userHome, ".gemini", "settings.json"),
    path.join(userHome, ".zcode", "cli", "config.json"),
  ];
  const receipts = carriers.map((c) => `${c}.hook-units-base`);
  const registry = path.join(home, "registry.json");
  const before = hashTree([...carriers, ...receipts, registry]);

  const stdinText = JSON.stringify({
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    tool_input: { command: "echo hi" },
    tool_response: { stdout: "hi" },
    session_id: "s5",
    cwd: dir,
  });

  const expectations = {
    zcode: (j) => assert.deepEqual(j, { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "verify ctx" } }),
    codex: (j) => assert.deepEqual(j, { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "verify ctx" } }),
    "claude-code": (j) => assert.deepEqual(j, { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "verify ctx" } }),
    copilot: (j) => assert.deepEqual(j, { additionalContext: "verify ctx" }),
    "gemini-cli": (j) => assert.deepEqual(j, { hookSpecificOutput: { hookEventName: "AfterTool", additionalContext: "verify ctx" } }),
  };
  for (const host of FIVE_HOSTS) {
    const r = cli({ home, userHome }, ["exec", "--host", host, "--unit", "verify-five/post-tool-use"], stdinText);
    assert.equal(r.code, 0, `${host} exec exit; stderr=${r.stderr}`);
    const j = JSON.parse(r.stdout.trim());
    expectations[host](j);
    if (host === "codex") {
      const validate = codexSchemaValidator("post-tool-use");
      const valid = validate(j);
      assert.ok(valid, `codex exec output schema: ${JSON.stringify(validate.errors)}`);
    }
  }
  // the provider saw the general envelope and the three HOOK_UNITS_* variables
  const received = JSON.parse(fs.readFileSync(dump, "utf8"));
  assert.equal(received.stdin.hook_event_name, "PostToolUse");
  assert.equal(received.stdin.tool_name, "Bash");
  assert.equal(received.env.host, "zcode"); // last run in the loop was zcode
  assert.equal(received.env.unit, "verify-five/post-tool-use");
  assert.ok(received.env.cwd);
  assert.ok(received.env.projectDir);

  const after = hashTree([...carriers, ...receipts, registry]);
  assert.equal(after, before, "exec must not write anything");

  // unknown unit id: exit 1 (a reported failure; neither pass nor block), empty
  // stdout, a stderr line naming the id
  const miss = cli({ home, userHome }, ["exec", "--host", "zcode", "--unit", "verify-five/missing"], stdinText);
  assert.equal(miss.code, 1);
  assert.equal(miss.stdout, "");
  assert.match(miss.stderr, /verify-five\/missing/);
});

test("D5 exec never throws: invalid JSON, empty stdin, huge stdin", async (t) => {
  const { home, userHome, root } = tempHome(t, "d5");
  const dir = root;
  const provider = writeProvider(dir);
  const dump = path.join(dir, "dump.json");
  const manifest = path.join(dir, "probe.json");
  fs.writeFileSync(
    manifest,
    JSON.stringify(
      {
        formatVersion: 1,
        provider: "verify-probe",
        units: [{ id: "verify-probe/post", event: "PostToolUse", run: [process.execPath, provider, "--case", "context", "--out", dump] }],
      },
      null,
      2
    ) + "\n"
  );
  const applied = cli({ home, userHome }, ["apply", manifest, "--host", "zcode", "--json"]);
  assert.equal(applied.code, 0);

  // invalid JSON
  let r = cli({ home, userHome }, ["exec", "--host", "zcode", "--unit", "verify-probe/post"], "{ this is not json");
  assert.equal(r.code, 0);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /^\[hook-units\] host stdin is not valid JSON/);

  // empty stdin: still a conclusion (the provider runs with the unit's event)
  r = cli({ home, userHome }, ["exec", "--host", "zcode", "--unit", "verify-probe/post"], "");
  assert.equal(r.code, 0);
  const j = JSON.parse(r.stdout.trim());
  assert.deepEqual(j, { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "verify ctx" } });

  // huge stdin (20 MB, well over the 10 MB input cap): terminates with a conclusion
  const huge = "x".repeat(20 * 1024 * 1024);
  r = cli({ home, userHome }, ["exec", "--host", "zcode", "--unit", "verify-probe/post"], huge);
  assert.equal(typeof r.code, "number", "process must exit with a code, not crash");
  assert.equal(r.code, 0);
  assert.match(r.stderr, /^\[hook-units\]/);
});

// ---------- E: a made-up host served by data alone ----------
test("E made-up host: validateForHost, compileUnit and parseOwnEntry serve an in-memory profile", () => {
  const base = JSON.parse(fs.readFileSync(path.join(repoRoot, "profiles", "zcode.json"), "utf8"));
  const madeup = JSON.parse(JSON.stringify(base));
  madeup.host = "madeup-host";
  madeup.name = "Made-up Host";
  madeup.matcher.kind = "claude"; // change a knob: exact-name matching, no aliases
  madeup.tools = {}; // no alias table at all
  madeup.config.carriers.user.path = "{home}/.madeup/config.json";
  madeup.config.carriers.project = {
    path: "{project}/.madeup/config.json",
    hooksPointer: "/hooks",
    envelope: "cowritten",
    admission: "trust",
  };

  const unit = {
    id: "verify/any",
    event: "PostToolUse",
    match: { tools: ["Write", "Edit"] },
    run: ["{node}", "{provider}/hook.mjs"],
    timeoutMs: 5000,
  };
  const validated = validateForHost(unit, "verify", madeup, { scope: "user", anchors: {} });
  assert.deepEqual(validated.verdicts, []);
  assert.equal(validated.event, "PostToolUse");
  assert.equal(validated.matcher, "Write|Edit"); // identity tokens, no alias expansion

  const ctx = { cliPath: "C:/cli/cli.js", nodePath: "C:/node/node.exe", scope: "user", anchors: {} };
  const compiled = compileUnit(unit, "verify", madeup, ctx);
  assert.deepEqual(compiled.verdicts, []);
  assert.equal(compiled.entry.type, "process");
  assert.equal(compiled.entry.command, "C:/node/node.exe");
  assert.deepEqual(compiled.entry.args, ["C:/cli/cli.js", "exec", "--host", "madeup-host", "--unit", "verify/any"]);
  assert.equal(compiled.entry.timeoutMs, 7000);

  assert.equal(parseOwnEntry(compiled.entry, madeup), "verify/any");
  // a foreign entry on the made-up host parses to nothing
  assert.equal(parseOwnEntry({ type: "process", command: "x.exe", args: ["a"] }, madeup), null);
});
