// The SDK-facing runtime context. It is deliberately a small, serializable
// descriptor so an in-process caller and a provider process can share the same
// stable view without exposing live handles across the process boundary.
import path from "node:path";

import { hookUnitsHome } from "../paths.js";

export const RUNTIME_CONTEXT_VERSION = 1;

function isObject(value) {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function clone(value) {
  if (Array.isArray(value)) return value.map(clone);
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, clone(child)]));
  return value;
}

function freezeDeep(value) {
  if (!isObject(value) && !Array.isArray(value)) return value;
  for (const child of Object.values(value)) freezeDeep(child);
  return Object.freeze(value);
}

function slot(value, fallback) {
  if (value == null) return fallback;
  if (typeof value === "string") return { path: value };
  if (!isObject(value)) throw new TypeError("runtime context slots must be objects or paths");
  return clone(value);
}

/**
 * Build a RuntimeContext descriptor. Callers may inject any of the six
 * descriptors to make SDK tests and embedders deterministic. Descriptors are
 * metadata, not live filesystem, lock or clock handles.
 */
export function createRuntimeContext(options = {}) {
  if (!isObject(options)) throw new TypeError("runtime context options must be an object");
  const homePath = typeof options.home === "string"
    ? options.home
    : typeof options.home?.path === "string"
      ? options.home.path
      : hookUnitsHome();
  const host = typeof options.host === "string" ? options.host : undefined;
  const profileVersion = Number.isInteger(options.profileVersion) ? options.profileVersion : 1;
  const context = {
    version: RUNTIME_CONTEXT_VERSION,
    home: slot(options.home, { path: homePath }),
    profiles: slot(options.profiles, host == null ? {} : { host, profileVersion }),
    registry: slot(options.registry, { path: path.join(homePath, "registry.json"), version: 1 }),
    filesystem: slot(options.filesystem, { mode: "read-only" }),
    lock: slot(options.lock, { path: path.join(homePath, "write.lock"), held: false }),
    clock: slot(options.clock, { source: "system" }),
  };
  return freezeDeep(context);
}

/** Convert a context to the JSON projection sent to a provider process. */
export function serializeRuntimeContext(context) {
  if (context == null) return undefined;
  if (!isObject(context) || context.version !== RUNTIME_CONTEXT_VERSION) {
    throw new Error(`runtime context version must be ${RUNTIME_CONTEXT_VERSION}`);
  }
  for (const slotName of ["home", "profiles", "registry", "filesystem", "lock", "clock"]) {
    if (context[slotName] != null && !isObject(context[slotName])) {
      throw new Error(`runtime context ${slotName} slot must be an object`);
    }
  }
  let projection;
  try {
    projection = JSON.parse(JSON.stringify(context));
  } catch (error) {
    throw new Error(`runtime context is not JSON-serializable: ${error.message}`);
  }
  if (!isObject(projection) || projection.version !== RUNTIME_CONTEXT_VERSION) {
    throw new Error(`runtime context version must be ${RUNTIME_CONTEXT_VERSION}`);
  }
  return projection;
}
