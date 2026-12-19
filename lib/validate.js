// Manifest validation: structural rules of unit-format sections 1-3 plus the
// per-host verdicts of section 6. One bad unit never hides another's verdicts.
import { profileIds, loadProfile, translateMatch } from "./profile.js";
// Circular by design: the overhead constant is owned by the compile module and
// only read inside function bodies, after both modules have evaluated.
import { ENTRY_OVERHEAD_MS } from "./compile.js";

// Fatal-class codes: the whole run is refused with zero writes
// (docs/spec/unit-format.md section 6). The trio marks a broken manifest;
// lock-busy is the run-level refusal of decision 0007 (a contended write
// lock), reported as a "*" verdict by the landing engine.
const FATAL_CODES = new Set(["schema-invalid", "duplicate-id", "matcher-invalid", "lock-busy"]);

export function isFatalCode(code) {
  return FATAL_CODES.has(code);
}

const SEGMENT = /^[a-z0-9][a-z0-9._-]*$/;
const UNIT_ID = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/;
const EVENT = /^[A-Z][A-Za-z]+$/;
const TOOL_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SEMVER = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const BUILTIN_ANCHORS = new Set(["node", "provider", "project_dir", "home"]);
const PLACEHOLDER = /\{([A-Za-z0-9._-]+)\}/g;

const OVERRIDABLE = new Set(["match", "run", "timeoutMs", "onError"]);
const TOP_KEYS = new Set(["formatVersion", "provider", "units"]);
const UNIT_KEYS = new Set(["id", "title", "event", "match", "protocol", "run", "timeoutMs", "onError", "enabled", "scope", "hosts", "overrides", "requires", "deprecated"]);

// Structural + semantic verdicts for the manifest as a whole (unit-format
// sections 1-3). Host is "*" because these verdicts are host-independent.
export function validateManifestShape(manifest) {
  const verdicts = [];
  const add = (unit, code, message) =>
    verdicts.push({ unit, host: "*", level: "error", code, message });
  if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) {
    add("<manifest>", "schema-invalid", "manifest must be a JSON object");
    return verdicts;
  }
  if (manifest.formatVersion !== 1) {
    add("<manifest>", "schema-invalid", "formatVersion must be 1");
  }
  for (const key of Object.keys(manifest)) {
    if (!TOP_KEYS.has(key)) add("<manifest>", "schema-invalid", `unknown top-level key "${key}"`);
  }
  if (typeof manifest.provider !== "string" || !SEGMENT.test(manifest.provider)) {
    add("<manifest>", "schema-invalid", "provider must match ^[a-z0-9][a-z0-9._-]*$");
  }
  if (!Array.isArray(manifest.units)) {
    add("<manifest>", "schema-invalid", "units must be an array");
    return verdicts;
  }
  const seen = new Set();
  manifest.units.forEach((unit, index) => {
    const problems = unitShapeProblems(unit);
    const label = typeof unit?.id === "string" && UNIT_ID.test(unit.id) ? unit.id : `#${index}`;
    for (const message of problems) add(label, "schema-invalid", message);
    if (typeof unit?.id === "string" && UNIT_ID.test(unit.id)) {
      if (manifest.provider != null && !unit.id.startsWith(`${manifest.provider}/`)) {
        add(unit.id, "schema-invalid", `id prefix must equal the provider "${manifest.provider}"`);
      }
      if (seen.has(unit.id)) {
        add(unit.id, "duplicate-id", `unit id "${unit.id}" appears more than once in this manifest`);
      }
      seen.add(unit.id);
    }
  });
  return verdicts;
}

// Shape of a match object, shared by units and override patches.
function matchProblems(match) {
  const problems = [];
  if (typeof match !== "object" || match === null || Array.isArray(match)) {
    return ["match must be an object"];
  }
  if (match.tools != null && match.pattern != null) {
    problems.push("match.tools and match.pattern are mutually exclusive");
  }
  if (match.tools == null && match.pattern == null) {
    problems.push("match must set tools or pattern");
  }
  if (match.tools != null) {
    if (!Array.isArray(match.tools) || match.tools.length < 1 || match.tools.some((t) => typeof t !== "string" || !TOOL_NAME.test(t))) {
      problems.push("match.tools must be a non-empty array of tool names");
    }
  }
  if (match.pattern != null && (typeof match.pattern !== "string" || match.pattern.length === 0)) {
    problems.push("match.pattern must be a non-empty string");
  }
  return problems;
}

// Schema + section-3 semantics of a single unit. Used by validateManifestShape
// and by compileUnit before rendering.
export function unitShapeProblems(unit) {
  const problems = [];
  if (typeof unit !== "object" || unit === null || Array.isArray(unit)) {
    return ["unit must be a JSON object"];
  }
  if (typeof unit.id !== "string" || !UNIT_ID.test(unit.id)) {
    problems.push('id must match "<provider>/<name>" with both parts lowercase segments');
  }
  for (const key of Object.keys(unit)) {
    if (!UNIT_KEYS.has(key)) problems.push(`unknown unit key "${key}"`);
  }
  if (typeof unit.event !== "string" || !EVENT.test(unit.event)) {
    problems.push("event must be an anchor-contract event name (e.g. PreToolUse)");
  }
  if (!Array.isArray(unit.run) || unit.run.length < 1 || unit.run.some((a) => typeof a !== "string")) {
    problems.push("run must be a non-empty array of strings");
  }
  if (unit.title != null && (typeof unit.title !== "string" || unit.title.length === 0)) {
    problems.push("title must be a non-empty string");
  }
  const match = unit.match;
  if (match != null) {
    problems.push(...matchProblems(match));
  }
  if (unit.protocol != null && !["general", "native"].includes(unit.protocol)) {
    problems.push('protocol must be "general" or "native"');
  }
  if (unit.timeoutMs != null && (!Number.isInteger(unit.timeoutMs) || unit.timeoutMs < 1)) {
    problems.push("timeoutMs must be a positive integer");
  }
  if (unit.onError != null && !["continue", "block"].includes(unit.onError)) {
    problems.push('onError must be "continue" or "block"');
  }
  if (unit.enabled != null && typeof unit.enabled !== "boolean") {
    problems.push("enabled must be a boolean");
  }
  if (unit.scope != null && !["user", "project"].includes(unit.scope)) {
    problems.push('scope must be "user" or "project"');
  }
  if (unit.hosts != null) {
    if (!Array.isArray(unit.hosts) || unit.hosts.length < 1 || unit.hosts.some((h) => typeof h !== "string" || !SEGMENT.test(h))) {
      problems.push("hosts must be a non-empty array of host segments");
    }
  }
  if (unit.requires != null) {
    if (typeof unit.requires !== "object" || unit.requires === null || Array.isArray(unit.requires)) {
      problems.push("requires must be an object");
    } else {
      if (Object.keys(unit.requires).length === 0) problems.push("requires must set at least one capability");
      for (const key of Object.keys(unit.requires)) {
        if (!["blocking", "cwd"].includes(key)) problems.push(`requires has unknown key "${key}"`);
      }
      if (unit.requires.blocking != null && typeof unit.requires.blocking !== "boolean") {
        problems.push("requires.blocking must be a boolean");
      }
      if (unit.requires.cwd != null && unit.requires.cwd !== "known") {
        problems.push('requires.cwd must be "known"');
      }
    }
  }
  if (unit.deprecated != null) {
    if (typeof unit.deprecated !== "object" || unit.deprecated === null || Array.isArray(unit.deprecated)) {
      problems.push("deprecated must be an object");
    } else {
      for (const key of Object.keys(unit.deprecated)) {
        if (!["since", "removeAfter", "replacement", "message"].includes(key)) {
          problems.push(`deprecated has unknown key "${key}"`);
        }
      }
      if (typeof unit.deprecated.since !== "string" || !SEMVER.test(unit.deprecated.since)) {
        problems.push("deprecated.since must be a semantic version");
      }
      if (unit.deprecated.removeAfter != null && (typeof unit.deprecated.removeAfter !== "string" || !SEMVER.test(unit.deprecated.removeAfter))) {
        problems.push("deprecated.removeAfter must be a semantic version");
      }
      if (unit.deprecated.replacement != null && (typeof unit.deprecated.replacement !== "string" || !UNIT_ID.test(unit.deprecated.replacement))) {
        problems.push('deprecated.replacement must match "<provider>/<name>"');
      }
      if (unit.deprecated.message != null && (typeof unit.deprecated.message !== "string" || unit.deprecated.message.length === 0)) {
        problems.push("deprecated.message must be a non-empty string");
      }
    }
  }
  const overrides = unit.overrides;
  if (overrides != null) {
    if (typeof overrides !== "object" || Array.isArray(overrides)) {
      problems.push("overrides must be an object keyed by host id");
    } else {
      for (const [host, patch] of Object.entries(overrides)) {
        if (!SEGMENT.test(host)) problems.push(`overrides key "${host}" is not a host segment`);
        if (typeof patch !== "object" || patch === null || Array.isArray(patch)) {
          problems.push(`overrides["${host}"] must be an object`);
          continue;
        }
        for (const key of Object.keys(patch)) {
          if (!OVERRIDABLE.has(key)) {
            problems.push(`overrides["${host}"] may only contain match, run, timeoutMs, onError`);
          }
        }
        if (patch.match != null) {
          problems.push(...matchProblems(patch.match).map((p) => `overrides["${host}"] ${p}`));
        }
        if (patch.run != null && (!Array.isArray(patch.run) || patch.run.length < 1 || patch.run.some((a) => typeof a !== "string"))) {
          problems.push(`overrides["${host}"].run must be a non-empty array of strings`);
        }
        if (patch.timeoutMs != null && (!Number.isInteger(patch.timeoutMs) || patch.timeoutMs < 1)) {
          problems.push(`overrides["${host}"].timeoutMs must be a positive integer`);
        }
        if (patch.onError != null && !["continue", "block"].includes(patch.onError)) {
          problems.push(`overrides["${host}"].onError must be "continue" or "block"`);
        }
      }
    }
  }
  return problems;
}

// The unit as it applies to one host: defaults filled, that host's overrides
// merged. overrides keys are match, run, timeoutMs, onError.
export function effectiveUnit(unit, hostId) {
  const patch = unit.overrides?.[hostId] ?? {};
  return {
    id: unit.id,
    title: unit.title,
    event: unit.event,
    protocol: unit.protocol ?? "general",
    run: patch.run ?? unit.run,
    match: patch.match ?? unit.match,
    timeoutMs: patch.timeoutMs ?? unit.timeoutMs ?? 10000,
    onError: patch.onError ?? unit.onError ?? "continue",
    enabled: unit.enabled ?? true,
    scope: unit.scope ?? "user",
    hosts: unit.hosts,
    requires: unit.requires,
    deprecated: unit.deprecated,
  };
}

// Every applicable section-6 verdict for one unit on one host.
export function validateForHost(unit, provider, profile, options = {}) {
  const { scope = "user", anchors = {} } = options;
  const verdicts = [];
  const host = profile.host;
  const u = effectiveUnit(unit, host);
  const add = (level, code, message) =>
    verdicts.push({ unit: u.id, host, level, code, message });

  if (u.hosts != null && !u.hosts.includes(host)) {
    add("info", "host-not-allowed", `unit is not declared for host "${host}"`);
    return { verdicts, event: u.event, matcher: null };
  }

  const known = profile.events?.[u.event];
  if (!known) {
    add("error", "event-unsupported", `host "${host}" has no event "${u.event}"`);
  }

  if (u.protocol === "general" && !profile.runtime) {
    add("error", "runtime-unmapped", `protocol "general" needs a runtime mapping, which the "${host}" profile lacks`);
  }

  const translated = translateMatch(u.match, profile, u.event);
  for (const v of translated.verdicts) verdicts.push({ ...v, unit: u.id });
  let matcher = translated.matcher;
  // A host that does no matching on this event cannot express a matcher at all.
  if (u.match != null && known && known.target === "none" && matcher != null) {
    add(
      "error",
      "matcher-not-applicable",
      `host "${host}" does no matching on ${u.event}; the declared matcher cannot be expressed there`,
    );
    matcher = null;
  }

  const limits = profile.config?.entry?.timeoutLimits;
  if (limits) {
    const byEvent = limits.byEvent?.[u.event];
    const min = byEvent?.minMs ?? limits.minMs;
    const max = byEvent?.maxMs ?? limits.maxMs;
    // The host sees timeoutMs plus the entry overhead added at landing time.
    const total = u.timeoutMs + ENTRY_OVERHEAD_MS;
    if ((min != null && total < min) || (max != null && total > max)) {
      add(
        "error",
        "timeout-out-of-range",
        `effective timeout ${total}ms is outside the "${host}" limits for ${u.event}` +
          (min != null || max != null ? ` (${min ?? "-"}..${max ?? "-"}ms)` : ""),
      );
    }
  }

  const failure = profile.config?.entry?.failure;
  if (u.onError === "block" && (!failure || !failure.blockableEvents.includes(u.event))) {
    add(
      "error",
      "policy-unexpressible",
      failure
        ? `onError "block" is not expressible for event ${u.event} on "${host}"`
        : `host "${host}" has no failure-policy field, so onError "block" cannot be expressed`,
    );
  }

  if (!profile.config?.carriers?.[u.scope]) {
    add("error", "scope-unsupported", `host "${host}" has no ${u.scope}-scope carrier`);
  }

  const capabilities = profile.capabilities;
  if (u.requires?.blocking === true) {
    const blocking = capabilities?.blocking;
    const events = Array.isArray(blocking?.events) ? blocking.events : [];
    if (blocking?.guarantee !== "guaranteed" || !events.includes(u.event)) {
      add(
        "error",
        "capability-unavailable",
        `unit requires guaranteed blocking for ${u.event}, which host "${host}" does not declare`,
      );
    }
  }
  const cwd = capabilities?.cwd;
  if (u.protocol === "general" || u.requires?.cwd === "known") {
    if (cwd?.required !== true || !["envelope", "native"].includes(cwd?.source)) {
      add(
        "error",
        "capability-unavailable",
        u.protocol === "general"
          ? `general protocol requires a known cwd, which host "${host}" does not declare`
          : `unit requires a known cwd, which host "${host}" does not declare`,
      );
    }
  }

  const knownAnchors = new Set(BUILTIN_ANCHORS);
  for (const name of Object.keys(anchors)) knownAnchors.add(name);
  for (const arg of Array.isArray(u.run) ? u.run : []) {
    for (const m of arg.matchAll(PLACEHOLDER)) {
      if (!knownAnchors.has(m[1])) {
        add("error", "placeholder-unknown", `run references unknown placeholder {${m[1]}}`);
      }
    }
  }

  if (u.enabled === false) {
    add("info", "disabled", "unit is disabled; it is validated but not landed");
  }

  if (u.deprecated) {
    const details = [`deprecated since ${u.deprecated.since}`];
    if (u.deprecated.removeAfter) details.push(`planned removal after ${u.deprecated.removeAfter}`);
    if (u.deprecated.replacement) details.push(`use ${u.deprecated.replacement}`);
    if (u.deprecated.message) details.push(u.deprecated.message);
    add("info", "deprecated", details.join("; "));
  }

  return { verdicts, event: u.event, matcher };
}

// Validate a whole manifest against profiles (default: every installed one).
export function validateManifest(manifest, options = {}) {
  const verdicts = validateManifestShape(manifest);
  const profiles = options.profiles ?? profileIds().map(loadProfile);
  if (Array.isArray(manifest?.units)) {
    for (const profile of profiles) {
      for (const unit of manifest.units) {
        const r = validateForHost(unit, manifest.provider, profile, options);
        verdicts.push(...r.verdicts);
      }
    }
  }
  const ok = !verdicts.some((v) => v.level === "error");
  return { verdicts, ok };
}
