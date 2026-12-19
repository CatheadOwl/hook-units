// Shared test helpers. Every test that can reach a carrier, the registry or a
// receipt points HOOK_UNITS_HOME and HOOK_UNITS_USER_HOME at a fresh temporary
// directory and asserts the resolved home really is under os.tmpdir() before
// anything is written.

import os from "node:os";
import path from "node:path";
import { mkdtempSync, rmSync } from "node:fs";

import { cliPath, hookUnitsHome } from "../../lib/paths.js";

function assertUnderTmpdir(resolved) {
  const tmp = path.resolve(os.tmpdir());
  const norm = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
  const prefix = norm(tmp.endsWith(path.sep) ? tmp : tmp + path.sep);
  const candidate = norm(path.resolve(resolved));
  if (candidate !== norm(tmp) && !candidate.startsWith(prefix)) {
    throw new Error(`safety: resolved path ${resolved} is not under ${tmp}`);
  }
}

// Create a fresh temporary home pair, point the env overrides at it, assert the
// resolved homes are under os.tmpdir(), and restore everything when the test
// ends. Returns { root, home, userHome } — home is <root>/hook-units-home,
// userHome is <root>/user-home; carrier paths rendered from {home} land under
// userHome.
export function tempHome(t, label = "run") {
  const root = mkdtempSync(path.join(os.tmpdir(), `hook-units-${label}-`));
  const previous = {
    home: process.env.HOOK_UNITS_HOME,
    user: process.env.HOOK_UNITS_USER_HOME,
  };
  const home = path.join(root, "hook-units-home");
  const userHomeDir = path.join(root, "user-home");
  process.env.HOOK_UNITS_HOME = home;
  process.env.HOOK_UNITS_USER_HOME = userHomeDir;
  assertUnderTmpdir(hookUnitsHome());
  assertUnderTmpdir(userHomeDir);
  t.after(() => {
    if (previous.home === undefined) delete process.env.HOOK_UNITS_HOME;
    else process.env.HOOK_UNITS_HOME = previous.home;
    if (previous.user === undefined) delete process.env.HOOK_UNITS_USER_HOME;
    else process.env.HOOK_UNITS_USER_HOME = previous.user;
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return { root, home, userHome: userHomeDir };
}

// A context for the landing engine shaped like lib/commands.js builds one.
// anchors: the user config anchors object.
export function makeCtx(anchors = {}) {
  return { cliPath: cliPath(), nodePath: process.execPath, anchors };
}
