// Host native stdin payload -> general envelope (runtime contract §2).
// Branches only on the profile's runtime.input knobs, never on host names.
import path from "node:path";
import { parsePatch, patchToolName } from "./patch.js";
import { serializeRuntimeContext } from "./context.js";

import { isPlainObject } from "../util.js";

/** The native key that carries a general field. The identical-names marker (or a missing table entry) means identical. */
export function nativeKeyFor(input, generalKey) {
  const fieldNames = input?.fieldNames;
  if (isPlainObject(fieldNames)) {
    const mapped = fieldNames[generalKey];
    return typeof mapped === "string" ? mapped : null;
  }
  return generalKey;
}

function nativeEventOf(src, input) {
  const key = nativeKeyFor(input, "hook_event_name");
  if (key && typeof src[key] === "string") return src[key];
  return undefined;
}

function nativeToolOf(src, input) {
  const nameKey = nativeKeyFor(input, "tool_name");
  const inputKey = nativeKeyFor(input, "tool_input");
  const name = nameKey && typeof src[nameKey] === "string" ? src[nameKey] : undefined;
  const toolInput = inputKey && src[inputKey] !== undefined ? src[inputKey] : undefined;
  return { name, toolInput };
}

function generalEventName(events, nativeEvent) {
  for (const [general, entry] of Object.entries(events ?? {})) {
    if (entry && entry.native === nativeEvent) return general;
  }
  return nativeEvent; // unmapped native name passes through
}

function nativeEventName(events, eventNames, generalEvent) {
  if (eventNames === "native") {
    const entry = events?.[generalEvent];
    if (entry && typeof entry.native === "string") return entry.native;
  }
  return generalEvent;
}

function matchesGroup(profileTools, group, toolName) {
  return Array.isArray(profileTools?.[group]) && profileTools[group].includes(toolName);
}

function isMcpTool(toolName) {
  return /^mcp(__|_)/.test(toolName);
}

function toAbsolute(cwd, raw) {
  const resolved = path.isAbsolute(raw) ? raw : path.resolve(cwd, raw);
  return resolved.replace(/\\/g, "/");
}

function buildToolProfile(generalTool, nativeToolInput, operations, profileTools, cwd) {
  const toolInput = isPlainObject(nativeToolInput) ? nativeToolInput : null;
  if (operations) {
    return { name: "file.modify", input: { operations } };
  }
  if (!toolInput) return null;
  if (matchesGroup(profileTools, "shell", generalTool) && typeof toolInput.command === "string") {
    return { name: "shell", input: { command: toolInput.command } };
  }
  if (matchesGroup(profileTools, "read", generalTool) && typeof toolInput.file_path === "string") {
    return { name: "file.read", input: { path: toAbsolute(cwd, toolInput.file_path) } };
  }
  if (
    (matchesGroup(profileTools, "edit", generalTool) || matchesGroup(profileTools, "write", generalTool)) &&
    typeof toolInput.file_path === "string"
  ) {
    const kind = matchesGroup(profileTools, "edit", generalTool) ? "edit" : "write";
    return { name: "file.modify", input: { operations: [{ kind, path: toAbsolute(cwd, toolInput.file_path) }] } };
  }
  if (isMcpTool(generalTool)) {
    return { name: "mcp", input: { name: generalTool, arguments: toolInput } };
  }
  if (matchesGroup(profileTools, "fetch", generalTool) && typeof toolInput.url === "string") {
    return { name: "web.fetch", input: { url: toolInput.url } };
  }
  if (matchesGroup(profileTools, "search", generalTool)) {
    const queries = Array.isArray(toolInput.queries)
      ? toolInput.queries
      : typeof toolInput.query === "string"
        ? [toolInput.query]
        : null;
    if (queries) return { name: "web.search", input: { queries } };
  }
  return null;
}

/**
 * Normalize a host native stdin payload into the general envelope.
 * native: parsed JSON (or null); profile: loaded host profile; unit: effective unit; cwd: base for relative paths.
 */
export function normalizeInput(native, profile, unit, cwd, options = {}) {
  const src = isPlainObject(native) ? native : {};
  const input = profile?.runtime?.input ?? {};
  const base = typeof cwd === "string" && cwd !== "" ? cwd : null;
  if (base == null) throw new Error("unknown-cwd: normalizeInput requires a non-empty cwd");

  // 1. Rename keys per fieldNames; then pass through every untouched native key.
  const envelope = { contractVersion: 1 };
  const consumed = new Set();
  const fieldNames = isPlainObject(input.fieldNames) ? input.fieldNames : null;
  if (fieldNames) {
    for (const [generalKey, nativeKey] of Object.entries(fieldNames)) {
      if (typeof nativeKey !== "string") continue;
      if (Object.prototype.hasOwnProperty.call(src, nativeKey)) {
        envelope[generalKey] = src[nativeKey];
        consumed.add(nativeKey);
      }
    }
  }
  for (const [key, value] of Object.entries(src)) {
    if (!consumed.has(key) && !(key in envelope)) envelope[key] = value;
  }

  // 2. General event name (unit's event when the payload carries none).
  const nativeEvent = nativeEventOf(src, input);
  let event;
  if (input.eventNames === "native") {
    event = nativeEvent !== undefined ? generalEventName(profile?.events, nativeEvent) : unit?.event;
  } else {
    event = nativeEvent !== undefined ? nativeEvent : unit?.event;
  }
  envelope.hook_event_name = event;

  const capabilities = options?.capabilities ?? profile?.capabilities;
  if (isPlainObject(capabilities)) envelope.capabilities = capabilities;
  if (options?.context != null) envelope.context = serializeRuntimeContext(options.context);
  if (isPlainObject(options?.contentDigest)) envelope.contentDigest = options.contentDigest;

  // 3. General tool name; patch tools keep native tool_input and parse operations.
  const { name: nativeTool, toolInput: nativeToolInput } = nativeToolOf(src, input);
  let generalTool = nativeTool;
  if (input.toolNames === "native" && typeof nativeTool === "string") {
    generalTool = input.nativeToolMap?.[nativeTool] ?? nativeTool;
  }
  let operations = null;
  if (
    typeof nativeTool === "string" &&
    Array.isArray(input.patchTools) &&
    input.patchTools.includes(nativeTool) &&
    isPlainObject(nativeToolInput) &&
    Array.isArray(input.patchInputKeys)
  ) {
    for (const key of input.patchInputKeys) {
      const value = nativeToolInput[key];
      if (typeof value === "string" && value.trim() !== "") {
        operations = parsePatch(value, base);
        break;
      }
    }
  }
  if (operations) {
    generalTool = patchToolName(operations);
  }
  if (nativeTool !== undefined) envelope.tool_name = generalTool;
  if (nativeToolInput !== undefined) envelope.tool_input = nativeToolInput;

  // 4. tool_profile (extension one); omitted when no group matches.
  const toolProfile = buildToolProfile(generalTool, nativeToolInput, operations, input.profileTools, base);
  if (toolProfile) envelope.tool_profile = toolProfile;

  // 5. host section (extension two): native values as received.
  const hostSection = { id: profile?.host, event: nativeEvent !== undefined ? nativeEvent : event };
  if (nativeTool !== undefined) hostSection.tool_name = nativeTool;
  if (nativeToolInput !== undefined) hostSection.tool_input = nativeToolInput;
  envelope.host = hostSection;

  return envelope;
}
