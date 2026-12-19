// Patch-text parsing for file.modify operations.
//
// Grammar (verified 2026-12-14 against the reference patch parser that defines
// this format):
//   "*** Begin Patch"                       (optional here; only headers required)
//   "*** Add File: <path>"
//   "*** Update File: <path>"  ["*** Move to: <path>"]
//   "*** Delete File: <path>"
//   "*** End Patch"
import path from "node:path";

const HEADER_RE = /^\*\*\* (Add File|Update File|Delete File|Move to): (.+)$/;

function absolutePath(cwd, raw) {
  const trimmed = raw.trim();
  const resolved = path.isAbsolute(trimmed) ? trimmed : path.resolve(cwd, trimmed);
  return resolved.replace(/\\/g, "/");
}

/**
 * Parse patch text into file.modify operations. Paths are absolute.
 * Throws when the text carries no recognizable header.
 */
export function parsePatch(text, cwd) {
  const lines = String(text).split(/\r?\n/);
  const operations = [];
  let lastUpdateIndex = -1;
  let found = false;
  for (const line of lines) {
    const match = HEADER_RE.exec(line.replace(/\r$/, ""));
    if (!match) continue;
    found = true;
    const verb = match[1];
    const target = absolutePath(cwd, match[2]);
    if (verb === "Add File") {
      operations.push({ kind: "write", path: target });
    } else if (verb === "Delete File") {
      operations.push({ kind: "delete", path: target });
    } else if (verb === "Update File") {
      operations.push({ kind: "edit", path: target });
      lastUpdateIndex = operations.length - 1;
    } else if (verb === "Move to") {
      const previous = lastUpdateIndex >= 0 ? operations[lastUpdateIndex] : null;
      if (!previous || previous.kind !== "edit") {
        throw new Error("'*** Move to:' header without a preceding '*** Update File:' header");
      }
      operations[lastUpdateIndex] = { kind: "move", from: previous.path, to: target };
      lastUpdateIndex = -1;
    }
  }
  if (!found) {
    throw new Error(
      "patch text carries no recognizable header (*** Add File:, *** Update File:, *** Delete File:, *** Move to:)"
    );
  }
  return operations;
}

/** A call is Edit when it modifies, deletes or moves anything, Write when it only creates. */
export function patchToolName(operations) {
  return operations.some((op) => op.kind !== "write") ? "Edit" : "Write";
}
