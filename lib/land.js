// The landing engine: apply (land), remove (retract), list (listState) and the
// runtime resolver (resolveUnit). Everything host-specific comes from profile
// data; nothing here branches on a host id. Writes follow registry-and-merge
// section 5: validate before write, the whole write run of apply and remove
// under the home write lock (decision 0007), carriers re-read before they are
// written (the defence against writers that do not take the lock), atomic
// writes, receipts after carriers, the registry once at the end.

import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { loadProfile } from "./profile.js";
import { effectiveUnit, isFatalCode, validateManifest } from "./validate.js";
import { compileUnit } from "./compile.js";
import { interpreterNormalizer } from "./interpreter.js";
import { userHome } from "./paths.js";
import { carrierFile, pointerSet, readCarrier, writeCarrier } from "./carrier.js";
import { findInstall, manifestUnitIds, readRegistry, saveRegistry } from "./registry.js";
import { readReceipt, saveReceipt } from "./receipt.js";
import { deepEqual, mergeHooks } from "./merge.js";
import { isPlainObject } from "./util.js";
import { isLockBusyError, withWriteLock } from "./lock.js";
import { skippedTarget } from "./report.js";
import { computeContentDigest } from "./digest.js";


function emptyResult() {
  return { verdicts: [], changes: [], conflicts: [], fatal: false, dryRun: false };
}

function addVerdict(result, verdict) {
  const key = [verdict.unit, verdict.host, verdict.level, verdict.code, verdict.message].join("|");
  const duplicate = result.verdicts.some((v) => [v.unit, v.host, v.level, v.code, v.message].join("|") === key);
  if (!duplicate) result.verdicts.push(verdict);
}

function addConflict(result, conflict) {
  result.conflicts.push(conflict);
}

// The unit ids other registered installs (same host, same carrier scope) own.
// Their live entries must survive a run of other manifests
// (registry-and-merge section 5: every run moves only its own registered ids).
// Ownership comes from the install record's `units`; a legacy record without
// it falls back to its manifest. An install with neither cannot be attributed,
// so the caller governs this run's own ids only. `list` surfaces the breakage.
function protectedIdsFor(registry, host, scope, runManifestPaths) {
  const protectedIds = new Set();
  let unknownOwner = false;
  for (const install of registry.installs) {
    if (runManifestPaths.has(install.manifest)) continue;
    if (install.scope !== scope || !Array.isArray(install.hosts) || !install.hosts.includes(host)) continue;
    if (Array.isArray(install.units)) {
      for (const id of install.units) protectedIds.add(id);
      continue;
    }
    try {
      for (const id of manifestUnitIds(JSON.parse(readFileSync(install.manifest, "utf8")))) protectedIds.add(id);
    } catch {
      unknownOwner = true;
    }
  }
  return { protectedIds, unknownOwner };
}

function carrierAdmission(profile, scope) {
  return profile.config?.carriers?.[scope]?.admission ?? "none";
}

// True when a carrier path lies outside the system temp directory.
function outsideTempDir(file, tempRoot, fold) {
  const relative = path.relative(tempRoot, fold(path.resolve(file)));
  return relative === "" || relative.startsWith("..") || path.isAbsolute(relative);
}

// ADR 0005 rule 4, enforced mechanically: nothing is written to a real host
// carrier. Every carrier a write would touch must lie under the system temp
// directory; ctx.allowRealCarriers lifts the refusal for a deliberate landing.
function refusedCarriers(profiles, scope, project, ctx) {
  if (ctx?.allowRealCarriers === true) return [];
  const fold = (value) => (process.platform === "win32" ? value.toLowerCase() : value);
  const tempRoot = fold(path.resolve(os.tmpdir()));
  const home = userHome();
  const refused = [];
  for (const profile of profiles) {
    if (!profile.config?.carriers?.[scope]) continue;
    const file = path.resolve(carrierFile(profile, scope, { home, project }));
    if (outsideTempDir(file, tempRoot, fold)) refused.push(file);
  }
  return refused;
}

// The same gate for converge, over every carrier the selected installs would
// touch. Each install is checked at its own scope and project directory, so
// one pass up front covers the whole run.
function refusedInstallCarriers(installs, ctx) {
  if (ctx?.allowRealCarriers === true) return [];
  const fold = (value) => (process.platform === "win32" ? value.toLowerCase() : value);
  const tempRoot = fold(path.resolve(os.tmpdir()));
  const home = userHome();
  const refused = [];
  for (const install of installs) {
    for (const host of install.hosts ?? []) {
      const profile = loadProfile(host);
      if (!profile.config?.carriers?.[install.scope]) continue;
      const file = path.resolve(carrierFile(profile, install.scope, { home, project: install.project }));
      if (outsideTempDir(file, tempRoot, fold) && !refused.includes(file)) refused.push(file);
    }
  }
  return refused;
}

// A refused write: fatal for the run, zero writes, one verdict naming the carrier.
function refuseWrite(result, refused) {
  result.fatal = true;
  result.verdicts.push({
    unit: "*",
    host: "*",
    level: "error",
    code: "write-refused",
    message:
      `refusing to write ${refused[0]}: it is outside the temp directory, and this build does not touch a real ` +
      "host configuration by default (decision 0005); pass --allow-real-carriers for a deliberate landing",
  });
  return result;
}

// A contended write lock (decision 0007): fatal for the run, zero writes, one
// verdict naming the lock file and the holder pid.
function lockBusyResult(result, error) {
  result.fatal = true;
  result.verdicts.push({
    unit: "*",
    host: "*",
    level: "error",
    code: "lock-busy",
    message: error.message,
  });
  return result;
}

function trustVerdict(unit, host, scope, carrierPath) {
  return {
    unit,
    host,
    scope,
    level: "info",
    code: "trust-required",
    message:
      `landed in ${carrierPath}, but this host runs the hook only after it is trusted in the host UI; ` +
      "a changed declaration must be trusted again",
  };
}

// Apply manifests: register them and land their units on the target hosts.
// A real write run holds the home write lock for everything after the carrier
// safety gate (decision 0007); dry runs and read-only paths never lock.
export function land({ manifests, profiles, scope = "user", project, ctx, dryRun = false }) {
  const result = emptyResult();
  result.dryRun = Boolean(dryRun);
  const refused = result.dryRun ? [] : refusedCarriers(profiles, scope, project, ctx);
  if (refused.length > 0) return refuseWrite(result, refused);
  if (result.dryRun) return runLanding(result, { manifests, profiles, scope, project, ctx, dryRun: true });
  try {
    return withWriteLock(() => runLanding(result, { manifests, profiles, scope, project, ctx, dryRun: false }));
  } catch (error) {
    if (isLockBusyError(error)) return lockBusyResult(result, error);
    throw error;
  }
}

// The landing sequence proper: registry checks, merge rounds, then carrier,
// receipt and registry writes.
function runLanding(result, { manifests, profiles, scope, project, ctx, dryRun }) {
  const registry = runValidationAndRegistryChecks(result, { manifests, profiles, scope, project, ctx, forApply: true });
  if (result.fatal) return result;

  const rounds = runMergeRounds(result, { registry, manifests, profiles, scope, project, ctx, dryRun });
  if (dryRun) return result;

  const landedHostsByManifest = writeRounds(result, rounds, { scope });
  saveReceiptsAndRegistry(result, rounds, { registry, manifests, scope, project, landedHostsByManifest });
  return result;
}

// Remove manifests: their ids become not desired on the target hosts, the
// merge removes or reports them, and the installs shrink (and vanish when no
// hosts are left). Retraction works from the install record alone: no
// validation, no compile — the manifest file may be gone or broken, the
// registry still knows the unit ids. Hosts without an install record are a
// no-op; a scope/project mismatch keeps the install-conflict refusal.
// Like land, the whole retraction is one critical section under the home
// write lock (decision 0007).
export function retract({ manifests, profiles, scope = "user", project, ctx }) {
  const result = emptyResult();
  const refused = refusedCarriers(profiles, scope, project, ctx);
  if (refused.length > 0) return refuseWrite(result, refused);
  try {
    return withWriteLock(() => runRetraction(result, { manifests, profiles, scope, project, ctx }));
  } catch (error) {
    if (isLockBusyError(error)) return lockBusyResult(result, error);
    throw error;
  }
}

function runRetraction(result, { manifests, profiles, scope, project, ctx }) {
  const registry = readRegistry();
  const profileHosts = profiles.map((p) => p.host);

  // A scope/project mismatch with the registered install is refused before any
  // write (fatal for the run, zero writes).
  let conflicted = false;
  for (const { path: file } of manifests) {
    const install = findInstall(registry, file);
    if (install == null) continue;
    const sameScope = install.scope === scope;
    const sameProject =
      scope !== "project" || path.resolve(install.project ?? "") === path.resolve(project ?? "");
    if (!sameScope || !sameProject) {
      result.verdicts.push({
        unit: file,
        host: "*",
        level: "error",
        code: "install-conflict",
        message:
          `this manifest is registered with scope "${install.scope}"` +
          (install.scope === "project" ? ` in project "${install.project}"` : "") +
          "; run remove with the same scope and project it was applied with",
      });
      conflicted = true;
    }
  }
  if (conflicted) {
    result.fatal = true;
    return result;
  }

  // Governed ids per host come from the install records of this run's
  // manifests, restricted to the named hosts.
  const unitsByHost = new Map();
  for (const { path: file } of manifests) {
    const install = findInstall(registry, file);
    if (install == null || !Array.isArray(install.units)) continue;
    for (const host of profileHosts) {
      if (!Array.isArray(install.hosts) || !install.hosts.includes(host)) continue;
      const set = unitsByHost.get(host) ?? new Set();
      for (const id of install.units) set.add(id);
      unitsByHost.set(host, set);
    }
  }

  const rounds = runRetractRounds(result, { profiles, scope, project, unitsByHost, ctx });
  writeRounds(result, rounds, { scope });

  // Receipts advance after the carriers. A refused/raced round never writes
  // (round.written is false). A conflicted round that wrote nothing to the
  // carrier leaves the receipt untouched instead of flipping conflicted: true;
  // a clean nothing retraction (!changed && no conflicts) still prunes stale ids.
  for (const round of rounds) {
    const hasConflicts = (round.merged?.conflicts?.length ?? 0) > 0;
    if (!round.written || round.merged == null || (!round.merged.changed && hasConflicts)) continue;
    const next = { version: 2, tool: "hook-units", ids: round.merged.ids };
    if (!deepEqual(next.ids, round.receipt.ids)) {
      saveReceipt(round.carrier.path, next);
    }
  }

  // Shrink installs only for hosts whose retraction succeeded cleanly for that
  // install: a lost race or refused carrier blocks the whole host; per-unit
  // merge conflicts (edited, duplicate) block installs owning a conflicted id.
  const wholeHostBlocked = new Set(
    rounds.filter((round) => round.raced || round.refused).map((round) => round.host),
  );
  const conflictedIdsByHost = new Map();
  for (const round of rounds) {
    const conflicts = round.merged?.conflicts ?? [];
    if (conflicts.length === 0) continue;
    const ids = new Set(conflicts.map((c) => c.id));
    conflictedIdsByHost.set(round.host, ids);
  }
  const hostBlockedForInstall = (host, install) => {
    if (wholeHostBlocked.has(host)) return true;
    const conflicted = conflictedIdsByHost.get(host);
    if (conflicted == null) return false;
    if (!Array.isArray(install.units)) return true;
    return install.units.some((id) => conflicted.has(id));
  };
  let registryChanged = false;
  const kept = [];
  for (const install of registry.installs) {
    const isRunManifest = manifests.some((m) => path.resolve(m.path) === install.manifest);
    if (!isRunManifest) {
      kept.push(install);
      continue;
    }
    const remaining = (install.hosts ?? []).filter(
      (h) => !profileHosts.includes(h) || hostBlockedForInstall(h, install),
    );
    if (remaining.length !== (install.hosts ?? []).length) registryChanged = true;
    if (remaining.length > 0) kept.push({ ...install, hosts: remaining });
    else registryChanged = true;
  }
  if (registryChanged) {
    saveRegistry({ version: 1, installs: kept });
  }
  return result;
}

// Converge: re-apply every registered install from the registry, each with its
// recorded hosts, scope and project directory — no manifest paths on the
// command line. The filters only narrow which install entries are selected; a
// selected install is re-applied with its full recorded hosts, so converge can
// never drop a host from a record.
//
// One write run: registry enumeration, the carrier safety gate and every
// per-manifest landing sit inside a single home write lock (decision 0007).
// The gate is judged once up front over all carriers the selected installs
// would touch; a refusal means zero writes for the whole run.
//
// A manifest that is missing or unreadable is an error verdict for its install
// entry only (codes manifest-missing / manifest-unreadable): the entry's
// registered carriers and record are left untouched — converge never removes
// — and the other installs still converge. The run's exit code reflects the
// error (the exit-code convention for a bad manifest), so `fatal` is set on
// the entry's result without stopping the loop.
export function converge({ ctx, dryRun = false, hosts = null, scope = null, project = null }) {
  const result = emptyResult();
  result.dryRun = Boolean(dryRun);
  result.installs = 0;
  result.results = [];
  result.skippedTargets = [];

  const runAll = () => {
    const registry = readRegistry();
    const selected = registry.installs.filter((install) => installSelected(install, { hosts, scope, project }));
    for (const install of registry.installs) {
      if (selected.includes(install)) continue;
      for (const host of install.hosts ?? []) {
        result.skippedTargets.push(skippedTarget(host, install.scope, install.project ?? null, "filtered"));
      }
    }
    if (selected.length === 0) return;
    if (!result.dryRun) {
      const refused = refusedInstallCarriers(selected, ctx);
      if (refused.length > 0) {
        refuseWrite(result, refused);
        for (const install of selected) {
          for (const host of install.hosts ?? []) {
            result.skippedTargets.push(skippedTarget(host, install.scope, install.project ?? null, "write-refused"));
          }
        }
        return;
      }
    }
    result.installs = selected.length;
    for (const install of selected) {
      const one = emptyResult();
      one.dryRun = result.dryRun;
      let manifest;
      try {
        manifest = JSON.parse(readFileSync(install.manifest, "utf8"));
      } catch (error) {
        const missing = error?.code === "ENOENT";
        one.fatal = true;
        one.verdicts.push({
          unit: install.manifest,
          host: "*",
          level: "error",
          code: missing ? "manifest-missing" : "manifest-unreadable",
          message: missing
            ? `the registered manifest ${install.manifest} is missing; this install was left untouched ` +
              "(nothing was removed; run remove with the recorded path to retract its entries)"
            : `the registered manifest ${install.manifest} cannot be read: ${error.message}; ` +
              "this install was left untouched (nothing was removed)",
        });
        result.results.push(installSummary(install, one));
        continue;
      }
      const profiles = (install.hosts ?? []).map((host) => loadProfile(host));
      runLanding(one, {
        manifests: [{ path: install.manifest, manifest }],
        profiles,
        scope: install.scope,
        project: install.project,
        ctx,
        dryRun: result.dryRun,
      });
      result.results.push(installSummary(install, one));
    }
  };

  if (result.dryRun) runAll();
  else {
    try {
      withWriteLock(runAll);
    } catch (error) {
      if (isLockBusyError(error)) return lockBusyResult(result, error);
      throw error;
    }
  }

  // Fold the per-install results into the run aggregate for the exit-code
  // decision. Verdicts are not folded: the run-level list carries only
  // run-level outcomes (write-refused, lock-busy), and an install-scoped
  // verdict stays in that install's own result (cli spec section 4).
  for (const one of result.results) {
    result.changes.push(...one.changes);
    result.conflicts.push(...one.conflicts);
    if (one.fatal) result.fatal = true;
  }
  return result;
}

// Filter semantics of converge: --scope narrows to one scope (--scope project
// additionally to one project directory), --host selects installs serving any
// of the named hosts.
function installSelected(install, { hosts, scope, project }) {
  if (scope != null && install.scope !== scope) return false;
  if (scope === "project" && project != null && path.resolve(install.project ?? "") !== path.resolve(project)) return false;
  if (hosts != null && hosts.length > 0) {
    const recorded = Array.isArray(install.hosts) ? install.hosts : [];
    if (!recorded.some((host) => hosts.includes(host))) return false;
  }
  return true;
}

// The per-install record converge reports: identity fields plus the apply-
// shaped landing result for that manifest (cli spec section 4).
function installSummary(install, one) {
  return {
    manifest: install.manifest,
    scope: install.scope,
    ...(install.scope === "project" ? { project: install.project ?? null } : {}),
    hosts: [...(install.hosts ?? [])],
    verdicts: one.verdicts,
    changes: one.changes,
    conflicts: one.conflicts,
    fatal: one.fatal,
    dryRun: one.dryRun,
  };
}

// Validation gate plus the registry-wide checks of the land algorithm. Any
// fatal verdict stops the whole run with zero writes.
function runValidationAndRegistryChecks(result, { manifests, profiles, scope, project, ctx, forApply }) {
  // Validate every manifest; fatal codes stop everything (zero writes).
  for (const { manifest } of manifests) {
    const { verdicts } = validateManifest(manifest, { profiles, scope, anchors: ctx?.anchors ?? {} });
    for (const verdict of verdicts) addVerdict(result, verdict);
  }
  if (result.verdicts.some((v) => v.level === "error" && isFatalCode(v.code))) {
    result.fatal = true;
    return null;
  }

  // Registry checks. v1 rule: one id is registered at most once per host, and
  // an install keeps the scope and project it was applied with.
  const registry = readRegistry();
  const ownerOfId = new Map();
  for (const { path: file, manifest } of manifests) {
    for (const id of manifestUnitIds(manifest)) {
      const previous = ownerOfId.get(id);
      if (previous != null && previous !== file) {
        result.verdicts.push({
          unit: id,
          host: "*",
          level: "error",
          code: "duplicate-id",
          message: `unit "${id}" is declared by two manifests of this run (${previous} and ${file})`,
        });
      } else {
        ownerOfId.set(id, file);
      }
    }
  }
  const profileHosts = profiles.map((p) => p.host);
  for (const { path: file, manifest } of manifests) {
    const install = findInstall(registry, file);
    if (install != null) {
      const sameScope = install.scope === scope;
      const sameProject =
        scope !== "project" || path.resolve(install.project ?? "") === path.resolve(project ?? "");
      if (!sameScope || !sameProject) {
        result.verdicts.push({
          unit: file,
          host: "*",
          level: "error",
          code: "install-conflict",
          message:
            `this manifest is registered with scope "${install.scope}"` +
            (install.scope === "project" ? ` in project "${install.project}"` : "") +
            (forApply
              ? "; remove it first before applying it with a different scope or project"
              : "; run remove with the same scope and project it was applied with"),
        });
      }
    }
    const runIds = manifestUnitIds(manifest);
    for (const other of registry.installs) {
      if (other.manifest === path.resolve(file)) continue;
      for (const host of profileHosts) {
        if (!Array.isArray(other.hosts) || !other.hosts.includes(host)) continue;
        // The ids the other install owns: its recorded units, or its manifest
        // for records that predate the units field.
        let otherIds = Array.isArray(other.units) ? other.units : null;
        if (otherIds == null) {
          try {
            otherIds = manifestUnitIds(JSON.parse(readFileSync(other.manifest, "utf8")));
          } catch {
            otherIds = [];
          }
        }
        for (const id of runIds) {
          if (!otherIds.includes(id)) continue;
          result.verdicts.push({
            unit: id,
            host,
            level: "error",
            code: "duplicate-id",
            message: `unit "${id}" is already registered for host "${host}" through ${other.manifest}`,
          });
        }
      }
    }
  }
  if (result.verdicts.some((v) => v.level === "error" && (v.code === "duplicate-id" || v.code === "install-conflict"))) {
    // Fatal for the whole run: zero writes (host files, receipts, registry).
    result.fatal = true;
    return null;
  }
  return registry;
}

// Per host: build the desired map, read the carrier and receipt, run the merge.
function runMergeRounds(result, { registry, manifests, profiles, scope, project, ctx, dryRun }) {
  const rounds = [];
  const runManifestPaths = new Set(manifests.map((m) => path.resolve(m.path)));
  const home = userHome();
  for (const profile of profiles) {
    const host = profile.host;
    const desired = {};
    const landedHostsByManifest = new Map();
    for (const { path: file, manifest } of manifests) {
      for (const unit of manifest.units ?? []) {
        const eff = effectiveUnit(unit, host);
        // Skip-infos and host-mapping errors were already reported by the
        // anchor-aware validation phase; look them up instead of re-deciding.
        const phaseInfo = result.verdicts.some(
          (v) => v.host === host && v.unit === eff.id && (v.code === "host-not-allowed" || v.code === "disabled"),
        );
        const phaseError = result.verdicts.find(
          (v) => v.host === host && v.unit === eff.id && v.level === "error",
        );
        if (eff.scope !== scope) {
          addVerdict(result, {
            unit: eff.id,
            host,
            level: "info",
            code: "scope-skipped",
            message: `unit scope is "${eff.scope}" but this run targets "${scope}"; not landed in this run`,
          });
          continue;
        }
        if (phaseInfo || phaseError != null) continue;
        const compiled = compileUnit(unit, manifest.provider, profile, {
          cliPath: ctx?.cliPath,
          nodePath: ctx?.nodePath,
          anchors: ctx?.anchors,
          scope,
          platform: ctx?.platform,
        });
        if (!isPlainObject(compiled.entry)) {
          // The validation phase saw no error, so this came from the compile
          // step itself (internal rendering check or an anchor-independent
          // re-validation); surface it instead of losing the unit silently.
          for (const v of compiled.verdicts) {
            if (v.level === "error") addVerdict(result, v);
          }
          continue;
        }
        desired[eff.id] = { entry: compiled.entry, event: compiled.event, matcher: compiled.matcher };
        const set = landedHostsByManifest.get(file) ?? new Set();
        set.add(host);
        landedHostsByManifest.set(file, set);
      }
    }

    // The receipt lives next to the carrier, so resolve the carrier path first.
    // A profile without a carrier for this scope cannot be read at all.
    const carrierPath = carrierFile(profile, scope, { home, project });
    const receipt = readReceipt(carrierPath);
    const carrier = readCarrier(profile, scope, { home, project });
    const { protectedIds, unknownOwner } = protectedIdsFor(registry, host, scope, runManifestPaths);
    // With an unattributable install on this carrier, nothing outside this
    // run's own ids is governed (no orphan pruning on that carrier this time).
    const governed = new Set(
      Object.keys(desired).concat(
        unknownOwner ? [] : Object.keys(receipt.ids).filter((id) => !protectedIds.has(id)),
      ),
    );

    const round = { profile, host, carrier, receipt, governed, landedHostsByManifest };

    // Nothing governed on this host: no merge, no carrier creation, no writes.
    if (governed.size === 0) {
      rounds.push(round);
      continue;
    }

    const doc = carrier.doc != null ? carrier.doc : {};
    const merged = mergeHooks({
      profile,
      hooks: carrier.hooks,
      doc,
      desired,
      ids: receipt.ids,
      governed,
      normalizeLive: interpreterNormalizer(ctx?.nodePath, ctx?.platform),
    });
    // Attach the merged hooks value back at the carrier's hooksPointer; for an
    // empty pointer the merged value is the whole document.
    round.doc = pointerSet(doc, carrier.hooksPointer, merged.hooks);
    round.merged = merged;

    if (merged.refused) {
      addConflict(result, {
        unit: "(carrier)",
        host,
        scope,
        kind: "edited",
        message: `${carrier.path}: ${merged.reason}`,
      });
      round.refused = true;
    } else {
      for (const decision of merged.decisions) {
        if (decision.action === "keep" || decision.action === "update" || decision.action === "add" || decision.action === "remove") {
          result.changes.push({
            unit: decision.id,
            host,
            scope,
            action: decision.action,
            ...(decision.recovery ? { recovery: true } : {}),
          });
        }
        // In a dry run the trust follow-up is shown for planned adds/updates;
        // after a real write it is emitted in writeRounds on success only.
        if (
          dryRun &&
          (decision.action === "add" || decision.action === "update") &&
          carrierAdmission(profile, scope) === "trust"
        ) {
          addVerdict(result, trustVerdict(decision.id, host, scope, carrier.path));
        }
      }
      for (const conflict of merged.conflicts) {
        addConflict(result, {
          unit: conflict.id,
          host,
          scope,
          kind: conflict.kind,
          message: `${carrier.path}: ${conflict.message}`,
        });
      }
    }
    rounds.push(round);
  }
  return rounds;
}

// Per host for retract: read the carrier and receipt, run the merge with an
// empty desired map and the install-record ids as governance. No compile, no
// validation — the manifests may be unreadable or gone. The interpreter
// spelling rule still applies, so an entry another writer re-spelled retracts
// instead of reading as a host edit.
function runRetractRounds(result, { profiles, scope, project, unitsByHost, ctx }) {
  const rounds = [];
  const home = userHome();
  const normalizeLive = interpreterNormalizer(ctx?.nodePath, ctx?.platform);
  for (const profile of profiles) {
    const host = profile.host;
    const governed = unitsByHost.get(host) ?? new Set();
    const carrierPath = carrierFile(profile, scope, { home, project });
    const receipt = readReceipt(carrierPath);
    const carrier = readCarrier(profile, scope, { home, project });
    const round = { profile, host, carrier, receipt, governed, landedHostsByManifest: new Map() };
    if (governed.size === 0) {
      rounds.push(round);
      continue;
    }
    const doc = carrier.doc != null ? carrier.doc : {};
    const merged = mergeHooks({
      profile,
      hooks: carrier.hooks,
      doc,
      desired: {},
      ids: receipt.ids,
      governed,
      normalizeLive,
    });
    round.doc = pointerSet(doc, carrier.hooksPointer, merged.hooks);
    round.merged = merged;
    if (merged.refused) {
      addConflict(result, {
        unit: "(carrier)",
        host,
        scope,
        kind: "edited",
        message: `${carrier.path}: ${merged.reason}`,
      });
      round.refused = true;
    } else {
      for (const decision of merged.decisions) {
        if (decision.action === "remove") {
          result.changes.push({ unit: decision.id, host, scope, action: "remove" });
        } else if (decision.action !== "nothing") {
          // With an empty desired map none of these can happen; record
          // defensively so nothing stays invisible.
          result.changes.push({ unit: decision.id, host, scope, action: decision.action });
        }
      }
      for (const conflict of merged.conflicts) {
        addConflict(result, {
          unit: conflict.id,
          host,
          scope,
          kind: conflict.kind,
          message: `${carrier.path}: ${conflict.message}`,
        });
      }
    }
    rounds.push(round);
  }
  return rounds;
}

// Write phase: carriers (race-guarded), then receipts, then the registry once.
function writeRounds(result, rounds, { scope }) {
  const landedHostsByManifest = new Map();
  for (const round of rounds) {
    if (round.refused || round.merged == null) continue;
    const { profile, host, carrier, merged } = round;
    let write = { race: false, normalized: false, path: carrier.path };
    if (merged.changed) {
      write = writeCarrier(carrier, round.doc);
      if (write.race) {
        // Decisions were pushed into result.changes before the write; the
        // raced carrier wrote nothing, so its recorded changes must not stay
        // (registry-and-merge section 5: changes list only what was written).
        // The race conflict itself stays.
        result.changes = result.changes.filter((c) => !(c.host === host && c.scope === scope));
        addConflict(result, {
          unit: "(carrier)",
          host,
          scope,
          kind: "race",
          message: `${carrier.path} changed while this run was in progress; nothing was written for this carrier`,
        });
        round.raced = true;
        continue;
      }
      if (write.normalized) {
        addVerdict(result, {
          unit: "*",
          host,
          level: "info",
          code: "carrier-reformatted",
          message: `${carrier.path} was not in the canonical format (two-space indent, trailing newline) and was reformatted`,
        });
      }
    }
    round.written = true;
    for (const [file, hosts] of round.landedHostsByManifest) {
      const set = landedHostsByManifest.get(file) ?? new Set();
      for (const h of hosts) set.add(h);
      landedHostsByManifest.set(file, set);
    }
    if (
      merged.changed &&
      carrierAdmission(profile, scope) === "trust"
    ) {
      for (const decision of merged.decisions) {
        if (decision.action === "add" || decision.action === "update") {
          addVerdict(result, trustVerdict(decision.id, host, scope, carrier.path));
        }
      }
    }
  }
  return landedHostsByManifest;
}

function saveReceiptsAndRegistry(result, rounds, { registry, manifests, scope, project, landedHostsByManifest }) {
  void result;
  for (const round of rounds) {
    if (!round.written || round.merged == null) continue;
    const next = { version: 2, tool: "hook-units", ids: round.merged.ids };
    if (!deepEqual(next.ids, round.receipt.ids)) {
      saveReceipt(round.carrier.path, next);
    }
  }
  // The registry is written once, after carriers and receipts: installs are
  // created keyed by the resolved manifest path, hosts union (a named --host
  // never drops other hosts), unit ids kept in step with the manifest.
  let registryChanged = false;
  for (const { path: file, manifest } of manifests) {
    const key = path.resolve(file);
    const hostsLanded = [...(landedHostsByManifest.get(file) ?? [])].sort();
    const units = manifestUnitIds(manifest).sort();
    const contentDigest = computeContentDigest(manifest, path.dirname(key));
    let install = findInstall(registry, key);
    if (install == null) {
      // Nothing landed on any host (every unit skipped, refused, or a lost
      // race): there is nothing to retract, so no install record is created.
      if (hostsLanded.length === 0) continue;
      install = {
        manifest: key,
        hosts: hostsLanded,
        units,
        scope,
        ...(scope === "project" ? { project: path.resolve(project ?? "") } : {}),
        installedAt: new Date().toISOString(),
        contentDigest,
      };
      registry.installs.push(install);
      registryChanged = true;
      continue;
    }
    const unioned = [...new Set([...install.hosts, ...hostsLanded])].sort();
    if (unioned.length !== install.hosts.length) {
      install.hosts = unioned;
      registryChanged = true;
    }
    if (!deepEqual(install.units, units)) {
      install.units = units;
      registryChanged = true;
    }
    if (hostsLanded.length > 0 && !deepEqual(install.contentDigest, contentDigest)) {
      install.contentDigest = contentDigest;
      registryChanged = true;
    }
  }
  if (registryChanged) saveRegistry(registry);
}


export { listState } from "./status.js";
export { resolveUnit } from "./resolve.js";
