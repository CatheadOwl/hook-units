// Read-only status reporting for `list`: computes per-unit states across
// registered installs and scans carriers for unregistered orphan entries.

import { readFileSync } from "node:fs";
import path from "node:path";

import { loadProfile } from "./profile.js";
import { effectiveUnit } from "./validate.js";
import { compileUnit, parseOwnEntry } from "./compile.js";
import { interpreterNormalizer } from "./interpreter.js";
import { userHome } from "./paths.js";
import { readCarrier } from "./carrier.js";
import { readRegistry } from "./registry.js";
import { readReceipt } from "./receipt.js";
import { classifyUnit, liveIndex } from "./merge.js";
import { isPlainObject } from "./util.js";
import { computeContentDigest, unitContentDigest } from "./digest.js";

// Per-unit rows for `list`: one row per unit of every registered install per
// host, computed from desired (registry + manifest, honouring enabled), live
// (carrier) and base (receipt). Entries that sit in a carrier, parse as one of
// ours, and have no registered install for that host and scope are reported
// with the unregistered state (the orphan scan at the end).
export function listState({ profiles, scope, project, ctx }) {
  const registry = readRegistry();
  const rows = [];
  // Unit ids the registered installs already account for, keyed by
  // scope|project|host|id — everything else that parses as ours is an orphan.
  const covered = new Set();
  const cover = (scopeName, projectDir, host, id) =>
    covered.add(`${scopeName}|${projectDir != null ? path.resolve(projectDir) : "*"}|${host}|${id}`);
  // Project directories of the registered project installs that survived the
  // filters: the project carriers the orphan scan can name.
  const projectDirs = new Set();
  const profileByHost = new Map((profiles ?? []).map((p) => [p.host, p]));
  const allHosts = profiles == null || profiles.length === 0;
  const home = userHome();
  const normalizeLive = interpreterNormalizer(ctx?.nodePath, ctx?.platform);
  for (const install of registry.installs) {
    if (scope != null && install.scope !== scope) continue;
    if (scope === "project" && project != null && path.resolve(install.project ?? "") !== path.resolve(project)) continue;
    const hosts = (install.hosts ?? []).filter((h) => allHosts || profileByHost.has(h));
    if (hosts.length === 0) continue;
    if (install.scope === "project") projectDirs.add(path.resolve(install.project ?? ""));

    let manifest = null;
    let manifestError = null;
    try {
      manifest = JSON.parse(readFileSync(install.manifest, "utf8"));
    } catch (error) {
      manifestError = error.message;
    }
    if (!isPlainObject(manifest)) {
      // The manifest is gone or broken; the install record still knows the ids.
      const ids = Array.isArray(install.units) ? install.units : [];
      if (ids.length === 0) {
        for (const host of hosts) {
          rows.push({
            unit: install.manifest,
            host,
            scope: install.scope,
            desired: false,
            live: false,
            base: false,
            state: "pristine",
            note: `registered manifest cannot be read: ${manifestError}`,
          });
        }
        continue;
      }
      for (const host of hosts) {
        const profile = profileByHost.get(host) ?? loadProfile(host);
        const carrier = readCarrier(profile, install.scope, { home, project: install.project });
        const receipt = readReceipt(carrier.path);
        const live = liveIndex(profile, carrier.hooks, normalizeLive);
        for (const id of ids) {
          cover(install.scope, install.project, host, id);
          const occurrences = live.get(id) ?? [];
          const base = receipt.ids[id];
          const baseEntry = base != null && base.applied !== undefined ? normalizeLive(base.applied, profile) : undefined;
          const decision = classifyUnit({
            occurrences,
            desiredState: null,
            baseEntry,
            hadBase: baseEntry !== undefined,
          });
          const state = decision.kind;
          rows.push({
            unit: id,
            host,
            scope: install.scope,
            desired: false,
            live: occurrences.length > 0,
            base: base != null,
            state,
            note: `registered manifest cannot be read: ${manifestError}`,
          });
        }
      }
      continue;
    }

    const currentDigest = computeContentDigest(manifest, path.dirname(install.manifest));

    for (const host of hosts) {
      const profile = profileByHost.get(host) ?? loadProfile(host);
      const carrier = readCarrier(profile, install.scope, { home, project: install.project });
      const receipt = readReceipt(carrier.path);
      const live = liveIndex(profile, carrier.hooks, normalizeLive);
      for (const unit of manifest.units ?? []) {
        const eff = effectiveUnit(unit, host);
        // A unit whose own scope differs from the install's scope was never
        // landed here (scope-skipped); it belongs to the other scope's run.
        if (eff.scope !== install.scope) continue;
        cover(install.scope, install.project, host, eff.id);
        const occurrences = live.get(eff.id) ?? [];
        const base = receipt.ids[eff.id];
        const baseEntry = base != null && base.applied !== undefined ? normalizeLive(base.applied, profile) : undefined;

        const hostAllowed = eff.hosts == null || eff.hosts.includes(host);
        const desired = eff.enabled !== false && hostAllowed;
        const compiled = compileUnit(unit, manifest.provider, profile, {
          cliPath: ctx?.cliPath,
          nodePath: ctx?.nodePath,
          anchors: ctx?.anchors,
          scope: install.scope,
          platform: ctx?.platform,
        });
        const compileError = compiled.verdicts.find((v) => v.level === "error");

        let state;
        let note;
        const contentDigest = unitContentDigest(currentDigest, eff.id);
        const recordedUnitDigest = install.contentDigest?.units?.[eff.id];
        const contentChanged =
          typeof recordedUnitDigest === "string" && contentDigest?.unit !== recordedUnitDigest;
        if (occurrences.length > 1) {
          state = "duplicate";
        } else if (desired && (compileError != null || !isPlainObject(compiled.entry))) {
          note = compileError?.message;
          const hasLive = occurrences[0] != null;
          if (hasLive) state = baseEntry !== undefined ? "update" : "add";
          else state = baseEntry !== undefined ? "recovery" : "add";
        } else {
          const desiredState = desired
            ? {
                event: profile.events?.[compiled.event]?.native ?? compiled.event,
                matcher: compiled.matcher ?? null,
                entry: compiled.entry,
              }
            : null;
          const decision = classifyUnit({
            occurrences,
            desiredState,
            baseEntry,
            hadBase: baseEntry !== undefined,
          });
          state = decision.kind === "update" && decision.recovery ? "recovery" : decision.kind;
        }

        const scriptBasename = providerScriptBasename(eff.run);
        if (scriptBasename != null && foreignEntryMentions(profile, carrier.hooks, scriptBasename)) {
          note =
            (note ? `${note}; ` : "") +
            `a foreign entry in ${carrier.path} also runs ${scriptBasename} (possible duplicate landing)`;
        }
        if (contentChanged) {
          note = (note ? `${note}; ` : "") + "provider or unit content differs from the registered digest; run converge or apply";
        }

        rows.push({
          unit: eff.id,
          host,
          scope: install.scope,
          desired,
          live: occurrences.length > 0,
          base: base != null,
          state,
          ...(contentDigest != null ? { contentDigest } : {}),
          ...(typeof recordedUnitDigest === "string" ? { contentChanged } : {}),
          ...(note != null ? { note } : {}),
        });
      }
    }
  }
  rows.push(...orphanRows({ profiles, scope, project, covered, projectDirs, ctx }));
  return rows;
}

// Orphan scan for `list`: entries that sit in a carrier and parse as one of
// ours (exec --host <host> --unit <id>) but have no registered install for
// that host and scope. `remove` works from the registry, so it cannot reach
// such an entry; the row's note says how to resolve it. The scan only names
// carriers the listing can name: the user carriers of the target hosts, the
// project carrier named by --scope project, and the project carriers of the
// registered project installs when every scope is listed. A carrier read
// fails loudly, like every other carrier read in this module.
function orphanRows({ profiles, scope, project, covered, projectDirs, ctx }) {
  const rows = [];
  const targetProfiles = profiles ?? [];
  const home = userHome();
  const normalizeLive = interpreterNormalizer(ctx?.nodePath, ctx?.platform);
  const targets = [];
  if (scope == null || scope === "user") {
    for (const profile of targetProfiles) targets.push({ profile, carrierScope: "user", projectDir: undefined });
  }
  if (scope == null || scope === "project") {
    const dirs = new Set(projectDirs);
    if (scope === "project" && project != null) dirs.add(path.resolve(project));
    for (const dir of [...dirs].sort()) {
      for (const profile of targetProfiles) targets.push({ profile, carrierScope: "project", projectDir: dir });
    }
  }
  for (const { profile, carrierScope, projectDir } of targets) {
    if (!profile.config?.carriers?.[carrierScope]) continue;
    const coveredKey = (id) => `${carrierScope}|${projectDir != null ? projectDir : "*"}|${profile.host}|${id}`;
    const carrier = readCarrier(profile, carrierScope, { home, project: projectDir });
    const live = liveIndex(profile, carrier.hooks, normalizeLive);
    if (live.size === 0) continue;
    const receipt = readReceipt(carrier.path);
    for (const [id, occurrences] of live) {
      if (occurrences.length === 0 || covered.has(coveredKey(id))) continue;
      rows.push({
        unit: id,
        host: profile.host,
        scope: carrierScope,
        ...(projectDir != null ? { project: projectDir } : {}),
        desired: false,
        live: true,
        base: receipt.ids[id] != null,
        state: "unregistered",
        note:
          `no registered install declares this unit for host "${profile.host}" at ${carrierScope} scope; ` +
          "re-apply the manifest that declares it to register it again, or remove the entry through the host's own " +
          "interface (remove works from the registry and cannot reach an unregistered entry)",
      });
    }
  }
  return rows;
}

// The file name of a {provider}-relative script in run, when there is one.
function providerScriptBasename(run) {
  if (!Array.isArray(run)) return null;
  const arg = run.find((a) => typeof a === "string" && a.includes("{provider}/"));
  if (arg == null) return null;
  const tail = arg.slice(arg.lastIndexOf("/") + 1);
  return tail.length > 0 ? tail : null;
}

// True when some foreign entry (not parsing to any of this host's ids) in the
// carrier mentions the given file name — the known coexistence hazard: two
// deployers landing the same script.
function foreignEntryMentions(profile, hooksValue, basename) {
  const layout = profile.config?.layout ?? {};
  const eventsKey = layout.eventsKey ?? null;
  const root = eventsKey == null ? hooksValue : hooksValue?.[eventsKey];
  if (root == null || typeof root !== "object") return false;
  const grouped = layout.family !== "flat";
  for (const value of Object.values(root)) {
    if (!Array.isArray(value)) continue;
    if (grouped) {
      for (const group of value) {
        if (!isPlainObject(group) || !Array.isArray(group.hooks)) continue;
        for (const entry of group.hooks) {
          if (parseOwnEntry(entry, profile) != null) continue;
          if (JSON.stringify(entry).includes(basename)) return true;
        }
      }
    } else {
      for (const entry of value) {
        if (parseOwnEntry(entry, profile) != null) continue;
        if (JSON.stringify(entry).includes(basename)) return true;
      }
    }
  }
  return false;
}

