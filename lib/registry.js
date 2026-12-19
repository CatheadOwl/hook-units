// The shared registry of registered manifests: <hookUnitsHome>/registry.json.
// A missing file is the empty registry; a version other than 1 is refused.
// Saves are atomic (temp file plus rename).

import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { atomicWriteFile } from "./carrier.js";
import { hookUnitsHome } from "./paths.js";

export function registryFile() {
  return join(hookUnitsHome(), "registry.json");
}

export function emptyRegistry() {
  return { version: 1, installs: [] };
}

export function readRegistry() {
  const file = registryFile();
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return emptyRegistry();
  }
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (error) {
    throw new Error(`registry ${file} is not valid JSON: ${error.message}`);
  }
  if (doc == null || typeof doc !== "object" || Array.isArray(doc)) {
    throw new Error(`registry ${file} must be a JSON object`);
  }
  if (doc.version !== 1) {
    throw new Error(
      `registry ${file} declares version ${JSON.stringify(doc.version)}; this build only reads version 1`,
    );
  }
  if (!Array.isArray(doc.installs)) {
    throw new Error(`registry ${file}: "installs" must be an array`);
  }
  return doc;
}

export function saveRegistry(registry) {
  if (registry == null || registry.version !== 1) {
    throw new Error("refusing to save a registry whose version is not 1");
  }
  if (!Array.isArray(registry.installs)) {
    throw new Error("refusing to save a registry whose installs are not an array");
  }
  atomicWriteFile(registryFile(), `${JSON.stringify(registry, null, 2)}\n`);
}

// The install record for one manifest path (resolved to an absolute path), or
// undefined when the manifest is not registered.
export function findInstall(registry, manifestPath) {
  const key = resolve(manifestPath);
  return registry.installs.find((install) => install.manifest === key);
}

// Every unit id declared by a manifest (string ids only).
export function manifestUnitIds(manifest) {
  if (!Array.isArray(manifest?.units)) return [];
  return manifest.units.map((unit) => unit?.id).filter((id) => typeof id === "string");
}
