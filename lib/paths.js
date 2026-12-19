// Path and config resolution. The environment overrides are read at call time,
// never at import time, so tests can point every read and write at a fresh
// temporary directory (HOOK_UNITS_HOME, HOOK_UNITS_USER_HOME).

import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

// The user's home directory; $HOOK_UNITS_USER_HOME wins when set and non-empty.
export function userHome() {
  const override = process.env.HOOK_UNITS_USER_HOME;
  if (override != null && override !== "") return override;
  return os.homedir();
}

// The hook-units state directory (registry, config); $HOOK_UNITS_HOME wins when
// set and non-empty, otherwise it is <userHome>/.hook-units.
export function hookUnitsHome() {
  const override = process.env.HOOK_UNITS_HOME;
  if (override != null && override !== "") return override;
  return path.join(userHome(), ".hook-units");
}

// Absolute path of this checkout; derived from this module's own URL, never a
// literal project path.
export function repoRoot() {
  return root;
}

// Absolute path of the CLI entry that gets registered on hosts.
export function cliPath() {
  return path.join(root, "bin", "cli.js");
}

// Read <hookUnitsHome>/config.json. A missing file is the default config; an
// unparsable file or a version other than 1 is refused (never guessed).
export function loadConfig() {
  const file = path.join(hookUnitsHome(), "config.json");
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return { version: 1, anchors: {}, hosts: [] };
  }
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (error) {
    throw new Error(`hook-units config ${file} is not valid JSON: ${error.message}`);
  }
  if (doc == null || typeof doc !== "object" || Array.isArray(doc)) {
    throw new Error(`hook-units config ${file} must be a JSON object`);
  }
  if (doc.version !== 1) {
    throw new Error(
      `hook-units config ${file} declares version ${JSON.stringify(doc.version)}; this build only reads version 1`,
    );
  }
  return doc;
}

// Replace {home} and {project} in a carrier path template. A template carrying
// {project} without a project directory is an error, not a guess.
export function renderPath(template, { home, project } = {}) {
  if (typeof template !== "string" || template.length === 0) {
    throw new Error(`carrier path template must be a non-empty string, got ${JSON.stringify(template)}`);
  }
  const resolvedHome = home ?? userHome();
  let out = template.replaceAll("{home}", resolvedHome);
  if (out.includes("{project}")) {
    if (project == null || project === "") {
      throw new Error(`carrier path "${template}" needs a project directory but none was given`);
    }
    out = out.replaceAll("{project}", project);
  }
  return out;
}
