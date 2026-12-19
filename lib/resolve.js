// Runtime unit resolver: looks up an installed unit by (host, unitId) from
// the registry and expands user-defined anchors in `run`. Read-only.

import { readFileSync } from "node:fs";
import path from "node:path";

import { loadProfile } from "./profile.js";
import { effectiveUnit } from "./validate.js";
import { loadConfig } from "./paths.js";
import { readRegistry } from "./registry.js";
import { unitContentDigest } from "./digest.js";

const ANCHOR = /\{([A-Za-z0-9._-]+)\}/g;

// Runtime resolver: find the install whose hosts include the host and whose
// manifest declares the unit, and return the effective unit with user anchors
// expanded in run (built-in placeholders stay for the runtime shim; a user
// anchor named like a built-in wins, per the unit-format placeholder table).
// Reads only the registry, the config, the manifest and the profile; writes
// nothing.
export function resolveUnit(host, unitId) {
  const registry = readRegistry();
  for (const install of registry.installs) {
    if (!Array.isArray(install.hosts) || !install.hosts.includes(host)) continue;
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(install.manifest, "utf8"));
    } catch {
      continue;
    }
    const raw = Array.isArray(manifest.units) ? manifest.units.find((u) => u?.id === unitId) : undefined;
    if (raw == null) continue;
    const profile = loadProfile(host);
    const config = loadConfig();
    const anchors = config.anchors ?? {};
    const unit = effectiveUnit(raw, host);
    unit.run = Array.isArray(unit.run)
      ? unit.run.map((arg) =>
          typeof arg === "string"
            ? arg.replace(ANCHOR, (whole, name) => (Object.hasOwn(anchors, name) ? anchors[name] : whole))
            : arg,
        )
      : unit.run;
    return {
      unit,
      rawUnit: raw,
      providerDir: path.dirname(install.manifest),
      manifest,
      manifestPath: install.manifest,
      scope: install.scope,
      project: install.project,
      // Runtime uses the snapshot recorded at the last successful landing.
      // list/apply/converge compute a fresh summary off the hot exec path.
      contentDigest: unitContentDigest(install.contentDigest, unitId),
      recordedContentDigest: install.contentDigest,
    };
  }
  return null;
}
