// Interpreter spelling equivalence for the entries this project lands. They
// always start with `node <entry>`, but every writer on a co-written carrier
// re-spells `node` its own way (the ZCode app writes the full path, the repo
// tool's deployer an 8.3 short path and splits the arguments), and a structural
// comparison then reads this project's own entry back as a host edit. The rule
// is registry-and-merge section 3: the interpreter's spelling is not part of
// equality. This module is the filesystem half of it; lib/merge.js stays pure
// and receives the result as a function.
import { realpathSync, statSync } from "node:fs";
import path from "node:path";

import { interpreterOf, withInterpreter } from "./compile.js";

// Windows paths are case-insensitive; every comparison folds there.
function fold(value, platform) {
  return platform === "win32" ? value.toLowerCase() : value;
}

function realPath(file) {
  try {
    return realpathSync.native(file);
  } catch {
    return null;
  }
}

// Where a bare name lands on the PATH of this process: each directory as
// given, on win32 also with each PATHEXT suffix when the name has no
// extension. Null when nothing resolves.
function resolveOnPath(name, platform, env) {
  const pathValue = env?.PATH ?? env?.Path ?? env?.path ?? "";
  const suffixes =
    platform === "win32" && path.extname(name) === ""
      ? String(env?.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)
      : [""];
  for (const raw of pathValue.split(platform === "win32" ? ";" : ":")) {
    const dir = raw.replace(/^"(.*)"$/, "$1");
    if (dir === "") continue;
    for (const suffix of suffixes) {
      const candidate = path.join(dir, name + suffix);
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        // Not there; the next directory or suffix may hold it.
      }
    }
  }
  return null;
}

// True when two interpreter tokens name the same executable: the same string,
// or two paths whose real paths coincide (8.3 short names, junctions,
// symlinks). A bare name is resolved against this process's PATH first; the
// host's hook-time PATH is assumed to be the same user environment (the
// cmd+powershell quoting rule lands `node.exe` that way).
export function sameExecutable(a, b, platform = process.platform, env = process.env) {
  if (typeof a !== "string" || typeof b !== "string" || a === "" || b === "") return false;
  if (a === b) return true;
  if (fold(a, platform) === fold(b, platform)) return platform === "win32";
  const locate = (token) => (path.isAbsolute(token) ? token : resolveOnPath(token, platform, env));
  const ra = realPath(locate(a));
  const rb = realPath(locate(b));
  return ra !== null && rb !== null && fold(ra, platform) === fold(rb, platform);
}

// The entry as this project compares it: its interpreter token re-spelled to
// `canonical` when both name the same executable, the entry itself otherwise.
// The copy lives in the comparison only; nothing is written back.
export function withCanonicalInterpreter(entry, profile, canonical, platform = process.platform, env = process.env) {
  if (typeof canonical !== "string" || canonical === "") return entry;
  const token = interpreterOf(entry, profile);
  if (token == null || token === canonical) return entry;
  if (!sameExecutable(token, canonical, platform, env)) return entry;
  return withInterpreter(entry, profile, canonical, platform);
}

// The normalizer liveIndex applies to the entries it collects: own entries
// come back with the interpreter in the spelling this run would render.
export function interpreterNormalizer(canonical, platform = process.platform, env = process.env) {
  return (entry, profile) => withCanonicalInterpreter(entry, profile, canonical, platform, env);
}
