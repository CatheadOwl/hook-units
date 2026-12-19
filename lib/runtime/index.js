// Runtime shim entry: host native stdin -> general envelope -> provider ->
// host native output. Registered per unit as: node <cli> exec --host <h> --unit <id>
// Never writes to disk; never lets an exception escape (CLI spec §5).
import fs from "node:fs";
import os from "node:os";
import { runProvider, IO_CAP_BYTES } from "./provider.js";
import { normalizeInput, nativeKeyFor } from "./normalize.js";
import { createRuntimeContext } from "./context.js";
import {
  classifyResult,
  translateStructured,
  translateBlock,
  translatePlain,
  translateFailure,
} from "./translate.js";

const PLACEHOLDER_RE = /\{([A-Za-z0-9._-]+)\}/g;

import { isPlainObject } from "../util.js";

function readInput(stdin) {
  if (stdin == null) return Promise.resolve(Buffer.alloc(0));
  if (Buffer.isBuffer(stdin)) return Promise.resolve(stdin);
  if (typeof stdin === "string") return Promise.resolve(Buffer.from(stdin, "utf8"));
  return new Promise((resolve, reject) => {
    const parts = [];
    let len = 0;
    stdin.on("data", (chunk) => {
      if (len < IO_CAP_BYTES) {
        parts.push(chunk);
        len += chunk.length;
      }
    });
    stdin.on("end", () => resolve(Buffer.concat(parts)));
    stdin.on("error", reject);
  });
}

function writeOut(stream, text) {
  if (!text) return;
  stream.write(text.endsWith("\n") ? text : `${text}\n`);
}

export async function runShim(options = {}) {
  const host = options.host;
  const unitId = options.unitId;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const clock = options.clock ?? Date.now;
  let unit = null;
  let profile = options.profile;
  const warnings = [];

  // Host output cap (host-profile knob runtime.output.maxOutputBytes): output
  // over the cap is not consumed by the host and leaves no record anywhere, so
  // the entry says so — one line on stderr, only on the exit-0 path where the
  // host consumes stdout; the exit-2 path must stay clean because the host
  // reads stderr as the block reason. The stdout is handed over unchanged:
  // truncating JSON only yields broken JSON.
  const noteOversizedOutput = (result) => {
    const cap = profile?.runtime?.output?.maxOutputBytes;
    if (typeof cap !== "number" || result.exit !== 0 || !result.stdout) return;
    const handed = result.stdout.endsWith("\n") ? result.stdout : `${result.stdout}\n`;
    const bytes = Buffer.byteLength(handed, "utf8");
    if (bytes <= cap) return;
    stderr.write(
      `[hook-units] output is ${bytes} bytes, over this host's maxOutputBytes cap of ${cap} bytes; the host will discard the output\n`
    );
  };

  const finish = (result) => {
    writeOut(stdout, result.stdout);
    writeOut(stderr, result.stderr);
    for (const warning of warnings) stderr.write(`[hook-units] ${warning}\n`);
    noteOversizedOutput(result);
    return typeof result.exit === "number" ? result.exit : 0;
  };
  const failWith = (reason) => finish(translateFailure(reason, profile, unit, warnings));

  try {
    // 1. Resolve the unit. An unresolvable unit has no onError to translate by, so
    // the entry reports a failure instead of choosing for it (CLI spec §5): the
    // host then applies the landed entry's own failure policy.
    const resolve = options.resolveUnit ?? (() => null);
    const resolved = await resolve(host, unitId);
    if (!resolved || !isPlainObject(resolved.unit)) {
      return finish({
        stdout: "",
        stderr: `[hook-units] unit "${unitId}" was not found in the registry; a failure is reported so the host applies the entry's own failure policy`,
        exit: 1,
      });
    }
    unit = resolved.unit;

    // 2. Read host stdin and parse it.
    const rawInput = await readInput(options.stdin ?? process.stdin);
    let native = null;
    let parseError = null;
    if (rawInput.length > 0) {
      try {
        native = JSON.parse(rawInput.toString("utf8"));
      } catch (error) {
        parseError = error;
      }
    }
    const input = profile?.runtime?.input ?? {};
    if (parseError) {
      return failWith(`host stdin is not valid JSON: ${parseError.message}`);
    }
    const cwdKey = native && isPlainObject(native) ? nativeKeyFor(input, "cwd") : null;
    const suppliedCwd = cwdKey && native ? native[cwdKey] : undefined;
    const hasKnownCwd = typeof suppliedCwd === "string" && suppliedCwd !== "";
    if (unit.protocol === "general" && !hasKnownCwd) {
      return failWith(`unknown-cwd: host did not provide a non-empty cwd for general unit "${unitId}"`);
    }
    const baseCwd =
      native && isPlainObject(native)
        ? (() => {
            const value = suppliedCwd;
            return hasKnownCwd ? value : process.cwd();
          })()
        : process.cwd();

    // 3. Normalize into the general envelope (general protocol only).
    const runtimeContext =
      unit.protocol === "general"
        ? options.context ??
          resolved.context ??
          createRuntimeContext({ host, profileVersion: profile?.profileVersion })
        : undefined;
    const envelope =
      unit.protocol === "general"
        ? normalizeInput(native, profile, unit, baseCwd, {
            context: runtimeContext,
            capabilities: options.capabilities,
            contentDigest: resolved.contentDigest,
          })
        : null;
    const envelopeCwd = envelope?.cwd ?? (hasKnownCwd ? suppliedCwd : process.cwd());

    // 4. Expand placeholders in run.
    const providerDir = typeof resolved.providerDir === "string" ? resolved.providerDir : "";
    const projectDir =
      typeof env.CLAUDE_PROJECT_DIR === "string" && env.CLAUDE_PROJECT_DIR !== "" ? env.CLAUDE_PROJECT_DIR : envelopeCwd;
    const placeholderValues = {
      node: process.execPath,
      provider: providerDir,
      project_dir: projectDir,
      home: os.homedir(),
      project: envelopeCwd,
      cwd: envelopeCwd,
    };
    let unresolvedPlaceholder = null;
    const run = (unit.run ?? []).map((part) =>
      String(part).replace(PLACEHOLDER_RE, (whole, name) => {
        if (!(name in placeholderValues)) {
          unresolvedPlaceholder = whole;
          return whole;
        }
        const value = placeholderValues[name];
        return value == null ? "" : String(value);
      })
    );
    if (unresolvedPlaceholder) {
      return failWith(`unresolved placeholder ${unresolvedPlaceholder} in run for unit "${unitId}"`);
    }

    // 5. Launch environment and working directory.
    const spawnCwd = fs.existsSync(envelopeCwd) ? envelopeCwd : process.cwd();
    const childEnv = { ...env };
    if (childEnv.CLAUDE_PROJECT_DIR === undefined) childEnv.CLAUDE_PROJECT_DIR = projectDir;
    childEnv.HOOK_UNITS_HOST = String(host ?? "");
    childEnv.HOOK_UNITS_UNIT_ID = String(unitId ?? "");
    childEnv.HOOK_UNITS_CWD = envelopeCwd;

    // 6. Run the provider with the unit's timeout and process-tree kill.
    const stdinData = unit.protocol === "general" ? JSON.stringify(envelope) : rawInput;
    const result = await runProvider({
      cmd: run,
      cwd: spawnCwd,
      env: childEnv,
      timeoutMs: unit.timeoutMs,
      stdinData,
      platform,
      clock,
    });

    // 7. Native protocol: forward unchanged; only timeout/launch failures are ours.
    if (unit.protocol === "native") {
      if (result.timedOut) return failWith(`provider timed out after ${unit.timeoutMs} ms`);
      if (result.spawnError) return failWith(`provider could not be launched: ${result.spawnError}`);
      writeOut(stdout, result.stdout);
      writeOut(stderr, result.stderr);
      return typeof result.exit === "number" ? result.exit : 1;
    }

    // 8. General protocol: classify and translate.
    const classified = classifyResult(result);
    let translated;
    if (classified.kind === "structured") {
      const providerHen = classified.json?.hookSpecificOutput?.hookEventName;
      if (typeof providerHen === "string" && providerHen !== unit.event) {
        translated = translateFailure(
          `provider returned hookEventName "${providerHen}" but unit "${unitId}" fires on "${unit.event}"`,
          profile,
          unit,
          warnings
        );
      } else {
        translated = translateStructured(classified.json, profile, unit, warnings);
      }
    } else if (classified.kind === "block") {
      translated = translateBlock(classified.reason, profile, unit, warnings, platform);
    } else if (classified.kind === "plain") {
      translated = translatePlain(classified.text, profile, unit, warnings);
    } else if (classified.kind === "failure") {
      translated = translateFailure(classified.reason, profile, unit, warnings, platform);
    } else {
      translated = { stdout: "", stderr: "", exit: 0 };
    }
    return finish(translated);
  } catch (error) {
    // Last resort: internal errors still resolve to a host conclusion.
    const reason = `internal error: ${error?.message ?? String(error)}`;
    // A failure before the unit was resolved (registry unreadable, manifest gone)
    // leaves no onError to translate by: reported as a failure, as above.
    if (unit == null) {
      return finish({ stdout: "", stderr: `[hook-units] ${reason}`, exit: 1 });
    }
    try {
      return finish(translateFailure(reason, profile, unit, warnings));
    } catch {
      warnings.length = 0;
      return finish({ stdout: "", stderr: `[hook-units] ${reason}`, exit: 0 });
    }
  }
}

export { IO_CAP_BYTES };
