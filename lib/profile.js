// Host profile loading and matcher translation. Branches only on the categories
// defined in docs/spec/host-profile.md; profile data lives in profiles/<id>.json.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const PROFILES_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "profiles");

// Charset of the "exact name or list" matcher form (anchor-contract semantics,
// unit-format section 4). Anything else is regex-form.
const LIST_CHARSET = /^[A-Za-z0-9_\- ,|]+$/;
const LIST_TOKEN = /^[A-Za-z0-9_\-]+$/;
// Matcher kinds whose regex path anchors or otherwise differs from the exact-list
// anchor semantics; the remaining kind is the exact-or-unanchored-regex anchor.
const REGEX_KINDS = new Set(["regex", "anchored-regex"]);
const SEGMENT = /^[a-z0-9][a-z0-9._-]*$/;
const EVENT = /^[A-Z][A-Za-z]+$/;
const TOOL_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const TARGETS = new Set(["tool", "prompt", "source", "response", "none"]);

export function profileIds() {
  return readdirSync(PROFILES_DIR)
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.slice(0, -".json".length))
    .sort();
}

export function loadProfile(id) {
  let raw;
  try {
    raw = readFileSync(join(PROFILES_DIR, `${id}.json`), "utf8");
  } catch {
    throw new Error(`host profile "${id}" not found`);
  }
  let profile;
  try {
    profile = JSON.parse(raw);
  } catch (err) {
    throw new Error(`host profile "${id}" is not valid JSON: ${err.message}`);
  }
  const problems = checkProfileShape(profile);
  if (problems.length > 0) {
    throw new Error(`host profile "${id}" is invalid: ${problems.join("; ")}`);
  }
  return profile;
}

export function nativeEventName(profile, generalEvent) {
  return profile.events?.[generalEvent]?.native;
}

// null when the pattern is regex-form; otherwise the list tokens.
export function simpleListTokens(pattern) {
  if (typeof pattern !== "string" || pattern.length === 0 || !LIST_CHARSET.test(pattern)) {
    return null;
  }
  const pieces = pattern.split(/[|,]/).map((t) => t.trim());
  if (pieces.some((t) => !LIST_TOKEN.test(t))) return null;
  return pieces;
}

// Translate a unit match object into a host matcher string. Token translation
// only applies to tool-target events; other targets pass literals through.
export function translateMatch(match, profile, event) {
  const verdicts = [];
  if (match == null) return { matcher: null, verdicts };
  const kind = profile.matcher?.kind;
  const toolNames = profile.matcher?.toolNames;
  const target = profile.events?.[event]?.target ?? "none";
  const translate = (token) => mapToken(token, profile, target, toolNames, verdicts);
  if (Array.isArray(match.tools)) {
    const tokens = uniq(match.tools.flatMap(translate));
    return { matcher: tokens.length > 0 ? tokens.join("|") : null, verdicts };
  }
  const pattern = match.pattern;
  if (typeof pattern !== "string") return { matcher: null, verdicts };
  const list = simpleListTokens(pattern);
  if (list != null) {
    const tokens = uniq(list.flatMap(translate));
    return { matcher: tokens.length > 0 ? tokens.join("|") : null, verdicts };
  }
  // Regex form: "*" and "**" are match-all on every host (host-profile rule 4).
  if (pattern === "*" || pattern === "**") {
    return { matcher: null, verdicts };
  }
  try {
    new RegExp(pattern);
  } catch {
    verdicts.push({
      unit: "",
      host: profile.host,
      level: "error",
      code: "matcher-invalid",
      message: `match.pattern does not compile as a regular expression: ${pattern}`,
    });
    return { matcher: null, verdicts };
  }
  if (toolNames !== "general") {
    verdicts.push({
      unit: "",
      host: profile.host,
      level: "error",
      code: "matcher-untranslatable",
      message: `regex-form matcher needs a host that matches general tool names; ${profile.host} matches ${toolNames} names`,
    });
    return { matcher: null, verdicts };
  }
  if (kind != null && REGEX_KINDS.has(kind)) {
    verdicts.push({
      unit: "",
      host: profile.host,
      level: "warning",
      code: "matcher-semantics",
      message: `host matcher semantics (${kind}) differ from the anchor contract for regex patterns`,
    });
  }
  return { matcher: pattern, verdicts };
}

function mapToken(token, profile, target, toolNames, verdicts) {
  if (target !== "tool") return [token];
  if (toolNames === "native") {
    const mapped = profile.tools?.[token];
    if (!mapped) {
      verdicts.push({
        unit: "",
        host: profile.host,
        level: "error",
        code: "tool-unsupported",
        message: `tool "${token}" is not in the host tool vocabulary`,
      });
      return [];
    }
    return mapped.split("|");
  }
  // General tool names: optional alias table, identity otherwise.
  const alias = profile.tools?.[token];
  return (alias ?? token).split("|");
}

function uniq(items) {
  return [...new Set(items)];
}

// Hand-written structural check of schema/host-profile.schema.json essentials.
// Returns a list of problems (empty when valid).
function checkProfileShape(p) {
  const problems = [];
  const bad = (msg) => problems.push(msg);
  if (typeof p !== "object" || p === null || Array.isArray(p)) return ["not an object"];
  if (p.profileVersion !== 1) bad("profileVersion must be 1");
  if (typeof p.host !== "string" || !SEGMENT.test(p.host)) bad("host must be a lowercase segment");
  if (typeof p.name !== "string" || p.name.length === 0) bad("name must be a non-empty string");
  if (typeof p.events !== "object" || p.events === null) bad("events must be an object");
  else {
    for (const [name, entry] of Object.entries(p.events)) {
      if (!EVENT.test(name)) bad(`event key "${name}" is not an event name`);
      if (typeof entry !== "object" || entry === null) bad(`event "${name}" must be an object`);
      else {
        if (typeof entry.native !== "string" || entry.native.length === 0) {
          bad(`event "${name}" needs a native name`);
        }
        if (!TARGETS.has(entry.target)) bad(`event "${name}" has an unknown target`);
      }
    }
  }
  const m = p.matcher;
  if (typeof m !== "object" || m === null) bad("matcher must be an object");
  else {
    if (typeof m.kind !== "string" || m.kind.length === 0) bad("matcher.kind must be a matcher-kind string");
    if (!["general", "native"].includes(m.toolNames)) bad("matcher.toolNames is unknown");
    if (m.invalidRegex != null && !["never-matches", "skip-and-report", "literal-fallback"].includes(m.invalidRegex)) {
      bad("matcher.invalidRegex is unknown");
    }
  }
  if (p.tools != null && (typeof p.tools !== "object" || Array.isArray(p.tools))) {
    bad("tools must be an object");
  }
  if (p.capabilities != null) {
    const capabilities = p.capabilities;
    if (typeof capabilities !== "object" || capabilities === null || Array.isArray(capabilities)) {
      bad("capabilities must be an object");
    } else {
      for (const key of Object.keys(capabilities)) {
        if (!["blocking", "cwd"].includes(key)) bad(`capabilities has an unknown key "${key}"`);
      }
      const blocking = capabilities.blocking;
      if (blocking != null) {
        if (typeof blocking !== "object" || blocking === null || Array.isArray(blocking)) {
          bad("capabilities.blocking must be an object");
        } else {
          if (!["guaranteed", "best-effort", "unknown"].includes(blocking.guarantee)) {
            bad("capabilities.blocking.guarantee is unknown");
          }
          if (!Array.isArray(blocking.events) || blocking.events.some((event) => !EVENT.test(event))) {
            bad("capabilities.blocking.events must be an event-name array");
          }
        }
      }
      const cwd = capabilities.cwd;
      if (cwd != null) {
        if (typeof cwd !== "object" || cwd === null || Array.isArray(cwd)) {
          bad("capabilities.cwd must be an object");
        } else {
          if (!["envelope", "native", "unknown"].includes(cwd.source)) bad("capabilities.cwd.source is unknown");
          if (typeof cwd.required !== "boolean") bad("capabilities.cwd.required must be a boolean");
        }
      }
    }
  }
  if (p.runtime != null && (!p.capabilities?.cwd || typeof p.capabilities.cwd !== "object")) {
    bad("runtime profiles must declare capabilities.cwd");
  }
  const c = p.config;
  if (typeof c !== "object" || c === null) {
    bad("config must be an object");
  } else {
    const carriers = c.carriers;
    if (typeof carriers !== "object" || carriers === null) bad("config.carriers must be an object");
    else {
      for (const [scope, carrier] of Object.entries(carriers)) {
        if (!["user", "project"].includes(scope)) bad(`carrier "${scope}" is not a scope`);
        if (typeof carrier !== "object" || carrier === null) bad(`carrier "${scope}" must be an object`);
        else {
          if (typeof carrier.path !== "string" || carrier.path.length === 0) {
            bad(`carrier "${scope}" needs a path`);
          }
          if (typeof carrier.hooksPointer !== "string" || !carrier.hooksPointer.startsWith("/")) {
            bad(`carrier "${scope}" needs a JSON-pointer hooksPointer`);
          }
          if (!["cowritten", "dedicated"].includes(carrier.envelope)) {
            bad(`carrier "${scope}" has an unknown envelope`);
          }
          if (carrier.admission != null && !["none", "trust"].includes(carrier.admission)) {
            bad(`carrier "${scope}" has an unknown admission`);
          }
        }
      }
    }
    const layout = c.layout;
    if (typeof layout !== "object" || layout === null) bad("config.layout must be an object");
    else if (!["grouped", "flat"].includes(layout.family)) bad("config.layout.family is unknown");
    const e = c.entry;
    if (typeof e !== "object" || e === null) bad("config.entry must be an object");
    else {
      if (e.type != null && (typeof e.type !== "object" || typeof e.type.field !== "string" || typeof e.type.value !== "string")) {
        bad("config.entry.type must be {field, value} or null");
      }
      const exec = e.exec;
      if (typeof exec !== "object" || exec === null) bad("config.entry.exec must be an object");
      else {
        if (!["argv", "shell"].includes(exec.form)) bad("config.entry.exec.form is unknown");
        if (typeof exec.commandKey !== "string") bad("config.entry.exec.commandKey is missing");
        if (exec.form === "argv" && typeof exec.argsKey !== "string") {
          bad("argv exec form needs an argsKey");
        }
      }
      const t = e.timeout;
      if (typeof t !== "object" || t === null || typeof t.field !== "string" || !["ms", "s"].includes(t.unit)) {
        bad("config.entry.timeout must be {field, unit: ms|s}");
      }
      if (!Array.isArray(e.allowedKeys) || e.allowedKeys.some((k) => typeof k !== "string")) {
        bad("config.entry.allowedKeys must be a string array");
      }
      const f = e.failure;
      if (f != null && (typeof f !== "object" || typeof f.field !== "string" || typeof f.block !== "string" || !Array.isArray(f.blockableEvents))) {
        bad("config.entry.failure must be {field, block, blockableEvents} or null");
      }
      const en = e.enable;
      if (en != null && (typeof en !== "object" || typeof en.field !== "string")) {
        bad("config.entry.enable must be {field} or null");
      }
      const label = e.label;
      if (label != null && (typeof label !== "object" || typeof label.field !== "string")) {
        bad("config.entry.label must be {field} or null");
      }
    }
  }
  if (p.runtime != null) {
    const r = p.runtime;
    const i = r.input;
    if (typeof i !== "object" || i === null) bad("runtime.input must be an object");
    else if (i.fieldNames == null || i.eventNames == null || i.toolNames == null) {
      bad("runtime.input needs fieldNames, eventNames and toolNames");
    }
    const o = r.output;
    if (typeof o !== "object" || o === null) bad("runtime.output must be an object");
    else if (o.strict == null || o.hookEventName == null || o.additionalContext == null || o.permissionDecision == null || o.updatedInput == null || o.permissionRequest == null || o.universal == null || o.block == null || o.exit2 == null || o.plainStdoutContext == null) {
      bad("runtime.output is missing required keys");
    }
    if (o.maxOutputBytes != null && (!Number.isInteger(o.maxOutputBytes) || o.maxOutputBytes < 1)) {
      bad("runtime.output.maxOutputBytes must be a positive integer");
    }
  }
  return problems;
}
