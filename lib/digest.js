// Stable content summaries for manifests and the provider inputs they declare.
// Digests are advisory metadata in v1. They make replacement visible without
// changing the landing or runtime decision rules.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const DIGEST_ALGORITHM = "sha256";

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value != null && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

export function canonicalJson(value) {
  return JSON.stringify(canonical(value));
}

function hashBytes(bytes) {
  return `${DIGEST_ALGORITHM}:${crypto.createHash(DIGEST_ALGORITHM).update(bytes).digest("hex")}`;
}

export function digestValue(value) {
  return hashBytes(Buffer.from(canonicalJson(value), "utf8"));
}

function providerReferences(unit, providerDir) {
  const references = [];
  for (const argument of Array.isArray(unit?.run) ? unit.run : []) {
    if (typeof argument !== "string" || !argument.includes("{provider}")) continue;
    const expanded = argument.replaceAll("{provider}", providerDir);
    let relative = path.relative(providerDir, expanded).replace(/\\/g, "/");
    if (relative === "") relative = ".";
    const outside = relative === ".." || relative.startsWith(`..${path.posix.sep}`) || path.isAbsolute(relative);
    let bytes = null;
    let missing = false;
    if (outside) {
      missing = true;
    } else {
      try {
        const stat = fs.statSync(expanded);
        if (stat.isFile()) bytes = fs.readFileSync(expanded);
        else missing = true;
      } catch {
        missing = true;
      }
    }
    references.push({
      path: relative,
      ...(bytes != null ? { digest: hashBytes(bytes) } : {}),
      ...(missing ? { missing: true } : {}),
      ...(outside ? { outside: true } : {}),
    });
  }
  const seen = new Map();
  for (const reference of references) seen.set(reference.path, reference);
  return [...seen.values()].sort((a, b) => a.path.localeCompare(b.path));
}

function unitSnapshot(unit, providerDir) {
  return { unit: canonical(unit), providerFiles: providerReferences(unit, providerDir) };
}

/**
 * Return a deterministic manifest/provider/unit summary. Provider content is
 * the bytes of files explicitly named with the {provider} placeholder in run.
 * This avoids generated files in a provider directory changing its summary.
 */
export function computeContentDigest(manifest, providerDir) {
  const units = Array.isArray(manifest?.units) ? manifest.units : [];
  const unitDigests = {};
  const providerInputs = [];
  for (const unit of units) {
    if (typeof unit?.id !== "string") continue;
    const snapshot = unitSnapshot(unit, providerDir);
    unitDigests[unit.id] = digestValue(snapshot);
    providerInputs.push({ id: unit.id, files: snapshot.providerFiles });
  }
  providerInputs.sort((a, b) => a.id.localeCompare(b.id));
  return {
    algorithm: DIGEST_ALGORITHM,
    manifest: digestValue(manifest),
    provider: digestValue({ provider: manifest?.provider ?? null, inputs: providerInputs }),
    units: unitDigests,
  };
}

export function unitContentDigest(summary, unitId) {
  if (summary == null || typeof summary !== "object") return undefined;
  const digest = summary.units?.[unitId];
  if (typeof digest !== "string") return undefined;
  return {
    algorithm: summary.algorithm ?? DIGEST_ALGORITHM,
    manifest: summary.manifest,
    provider: summary.provider,
    unit: digest,
  };
}
