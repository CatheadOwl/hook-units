// Provider result classification (runtime contract §4) and translation into
// the host's native output per the profile's runtime.output knobs.
// Branches only on knob values, never on host names.

import { isPlainObject } from "../util.js";

function trimmed(value) {
  return typeof value === "string" ? value.trim() : "";
}

/** runtime contract §4: none | structured | plain | block | failure */
export function classifyResult({ exit, stdout, stderr, timedOut, spawnError }) {
  if (timedOut) return { kind: "failure", reason: "provider timed out" };
  if (spawnError) return { kind: "failure", reason: `provider could not be launched: ${spawnError}` };
  if (exit === 2) {
    const reason = trimmed(stderr) || trimmed(stdout) || "provider blocked without a reason (exit code 2)";
    return { kind: "block", reason };
  }
  if (exit === 0) {
    const text = typeof stdout === "string" ? stdout : "";
    if (trimmed(text) === "") return { kind: "none" };
    let parsed;
    try {
      parsed = JSON.parse(trimmed(text));
    } catch {
      return { kind: "plain", text };
    }
    if (isPlainObject(parsed)) return { kind: "structured", json: parsed };
    return { kind: "plain", text };
  }
  const detail = trimmed(stderr) || trimmed(stdout) || `exit code ${exit}`;
  return { kind: "failure", reason: `provider failed (${detail})` };
}

// --- structured translation -------------------------------------------------

function nativeEventName(profile, eventNames, generalEvent) {
  if (eventNames === "native") {
    const entry = profile?.events?.[generalEvent];
    if (entry && typeof entry.native === "string") return entry.native;
  }
  return generalEvent;
}

/** Map a general permissionDecision value through permissionDecisionValues. Returns null when dropped. */
function mapDecisionValue(value, output, warnings) {
  const values = isPlainObject(output.permissionDecisionValues) ? output.permissionDecisionValues : {};
  const mapped = values[value] === undefined ? value : values[value];
  if (mapped !== null) return mapped;
  if (value === "ask" && output.unsupportedAsk === "deny") {
    const denyTarget = values.deny === undefined ? "deny" : values.deny;
    if (denyTarget === null) {
      warnings.push('permissionDecision "ask" is not supported by this host profile; dropped');
      return null;
    }
    warnings.push('permissionDecision "ask" is not supported by this host profile; degraded to deny per unsupportedAsk');
    return denyTarget;
  }
  warnings.push(
    `permissionDecision "${value}" is not supported by this host profile; dropped${value === "ask" ? " per unsupportedAsk" : ""}`
  );
  return null;
}

const UNIVERSAL_FIELDS = ["continue", "stopReason", "systemMessage", "suppressOutput"];
const HSO_PLACED_KEYS = new Set([
  "hookEventName",
  "permissionDecision",
  "permissionDecisionReason",
  "updatedInput",
  "additionalContext",
  "decision",
]);

export function translateStructured(json, profile, unit, warnings) {
  const output = profile?.runtime?.output ?? {};
  const event = unit?.event;
  const eventNames = profile?.runtime?.input?.eventNames;
  const out = {};
  let hsoOut = null;
  const ensureHso = () => (hsoOut ??= {});
  const consumed = new Set();

  const hso = isPlainObject(json.hookSpecificOutput) ? json.hookSpecificOutput : null;
  if (hso) consumed.add("hookSpecificOutput");

  // hookEventName placement
  const providerHen = hso && typeof hso.hookEventName === "string" ? hso.hookEventName : undefined;
  if (output.hookEventName === "required") {
    ensureHso().hookEventName = nativeEventName(profile, eventNames, event);
  } else if (output.hookEventName === "optional" && providerHen !== undefined) {
    ensureHso().hookEventName = nativeEventName(profile, eventNames, providerHen);
  } else if (output.hookEventName === "forbidden" && providerHen !== undefined) {
    warnings.push('hookEventName is forbidden by this host profile; dropped');
  }

  // permissionDecision (+ paired reason)
  const knobPd = output.permissionDecision;
  if (hso && hso.permissionDecision !== undefined) {
    if (knobPd === "unsupported") {
      warnings.push("hookSpecificOutput.permissionDecision is not supported by this host profile; dropped");
    } else {
      const mapped = mapDecisionValue(hso.permissionDecision, output, warnings);
      if (mapped !== null) {
        const reason = hso.permissionDecisionReason;
        if (reason !== undefined && typeof reason !== "string") {
          warnings.push("permissionDecisionReason must be a string; dropped");
        }
        if (knobPd === "topLevel") {
          out.permissionDecision = mapped;
          if (typeof reason === "string") out.permissionDecisionReason = reason;
        } else if (knobPd === "topLevel:decision") {
          // Decision to the top-level key "decision", reason to the top-level key "reason".
          out.decision = mapped;
          if (typeof reason === "string") out.reason = reason;
        } else {
          ensureHso().permissionDecision = mapped;
          if (typeof reason === "string") ensureHso().permissionDecisionReason = reason;
        }
      }
    }
  }

  // updatedInput
  if (hso && hso.updatedInput !== undefined) {
    const knob = output.updatedInput;
    if (knob === "topLevel:modifiedArgs") {
      out.modifiedArgs = hso.updatedInput;
    } else if (knob === "hookSpecificOutput.tool_input") {
      ensureHso().tool_input = hso.updatedInput;
    } else if (knob === "hookSpecificOutput") {
      ensureHso().updatedInput = hso.updatedInput;
    } else {
      warnings.push("hookSpecificOutput.updatedInput is not supported by this host profile; dropped");
    }
  }

  // PermissionRequest decision.behavior
  const prDecision = hso && isPlainObject(hso.decision) ? hso.decision : null;
  if (prDecision) {
    const knob = output.permissionRequest;
    const behavior = typeof prDecision.behavior === "string" ? prDecision.behavior : undefined;
    const message = typeof prDecision.message === "string" ? prDecision.message : undefined;
    if (knob === "topLevel") {
      if (behavior !== undefined) out.behavior = behavior;
      if (message !== undefined) out.message = message;
    } else if (knob === "hookSpecificOutput.decision") {
      const decision = {};
      if (behavior !== undefined) decision.behavior = behavior;
      if (message !== undefined) decision.message = message;
      if (Object.keys(decision).length > 0) ensureHso().decision = decision;
    } else {
      warnings.push("hookSpecificOutput.decision is not supported by this host profile; dropped");
    }
  }

  // additionalContext
  if (hso && typeof hso.additionalContext === "string") {
    if (output.additionalContext === "topLevel") {
      out.additionalContext = hso.additionalContext;
    } else if (output.additionalContext === "hookSpecificOutput") {
      ensureHso().additionalContext = hso.additionalContext;
    } else {
      warnings.push("hookSpecificOutput.additionalContext is not supported by this host profile; dropped");
    }
  }

  // top-level decision: "block"
  let exitOverride = null;
  let stderrOverride = "";
  if (json.decision === "block") {
    consumed.add("decision");
    const reason = typeof json.reason === "string" ? json.reason : "";
    consumed.add("reason");
    if (output.block === "exit2") {
      exitOverride = 2;
      stderrOverride = reason;
    } else {
      out.decision = "block";
      out.reason = reason;
    }
  }

  // universal fields
  for (const field of UNIVERSAL_FIELDS) {
    const value = json[field];
    if (value === undefined) continue;
    consumed.add(field);
    const supported = output.universal ? output.universal[field] : true;
    if (supported === false) {
      warnings.push(`universal field "${field}" is not supported by this host profile; dropped`);
      continue;
    }
    out[field] = value;
  }

  // leftover keys: drop with warnings under strict, keep otherwise
  if (hso) {
    const leftover = Object.keys(hso).filter((key) => !HSO_PLACED_KEYS.has(key));
    if (output.strict) {
      for (const key of leftover) warnings.push(`dropped key "hookSpecificOutput.${key}" (not placed by host profile)`);
    } else {
      for (const key of leftover) ensureHso()[key] = hso[key];
    }
  }
  const topLevelLeftover = Object.keys(json).filter((key) => !consumed.has(key));
  if (output.strict) {
    for (const key of topLevelLeftover) warnings.push(`dropped key "${key}" (not placed by host profile)`);
  } else {
    for (const key of topLevelLeftover) out[key] = json[key];
  }

  if (hsoOut) {
    // When the provider supplied no hookSpecificOutput, an object that only
    // carries the synthesized hookEventName is noise that strict hosts reject;
    // omit it until something real is placed inside.
    const keys = Object.keys(hsoOut);
    const onlySynthesizedEvent = hso === null && keys.every((key) => key === "hookEventName");
    if (!onlySynthesizedEvent) out.hookSpecificOutput = hsoOut;
  }
  if (exitOverride === 2) return { stdout: "", stderr: stderrOverride, exit: 2 };
  return { stdout: JSON.stringify(out), stderr: "", exit: 0 };
}

// --- block / plain / failure translation ------------------------------------

// Whether the host can see a hook process's exit code 2 on this platform. On
// the platforms the profile lists as unreliable the host's launcher shell
// reports every failure as 1 (PowerShell's -Command does), so a block has to
// travel as JSON instead.
function exit2Travels(output, platform) {
  const exit2 = output.exit2;
  if (!isPlainObject(exit2)) return false;
  const unreliable = Array.isArray(exit2.unreliablePlatforms) ? exit2.unreliablePlatforms : [];
  return !unreliable.includes(platform);
}

export function translateBlock(reason, profile, unit, warnings, platform = process.platform) {
  const output = profile?.runtime?.output ?? {};
  const blocks = Array.isArray(output.exit2?.blocks) ? output.exit2.blocks : [];
  const listed = blocks.includes(unit?.event);
  if (listed && exit2Travels(output, platform)) {
    return { stdout: "", stderr: reason, exit: 2 };
  }
  if (output.block === "json") {
    if (listed) {
      warnings.push(`exit code 2 does not reach this host on ${platform}; the block travels as JSON`);
    }
    return { stdout: JSON.stringify({ decision: "block", reason }), stderr: "", exit: 0 };
  }
  if (listed) {
    warnings.push(`exit code 2 does not reach this host on ${platform} and the host takes no JSON block; block downgraded to a warning`);
  } else {
    warnings.push(
      `event ${unit?.event ?? "(unknown)"} does not support blocking on this host profile; block downgraded to a warning`
    );
  }
  return { stdout: "", stderr: "", exit: 0 };
}

export function translatePlain(text, profile, unit, warnings) {
  const output = profile?.runtime?.output ?? {};
  const plainEvents = Array.isArray(output.plainStdoutContext) ? output.plainStdoutContext : [];
  if (plainEvents.includes(unit?.event)) {
    return { stdout: text, stderr: "", exit: 0 };
  }
  // Runtime contract section 4: plain stdout counts as context only on the
  // events the profile lists; everywhere else it is ignored. It is never
  // upgraded to additionalContext, and it is not dropped silently: one line on
  // stderr says what was ignored.
  warnings.push(
    `plain stdout on ${unit?.event ?? "(unknown)"} is ignored; only ${plainEvents.length > 0 ? plainEvents.join(", ") : "no event"} takes plain stdout as context on this host`
  );
  return { stdout: "", stderr: "", exit: 0 };
}

export function translateFailure(reason, profile, unit, warnings, platform = process.platform) {
  if (unit?.onError === "block") {
    return translateBlock(reason, profile, unit, warnings, platform);
  }
  return { stdout: "", stderr: `[hook-units] ${reason}`, exit: 0 };
}
