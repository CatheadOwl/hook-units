// The per-home write lock (decision 0007, registry-and-merge section 5): one
// lock file <hook-units home>/write.lock held for the whole write run of apply
// and remove, from the first registry read to the last write. Read-only
// commands and dry runs never take it.
//
// Acquisition is an exclusive create ("wx") — atomic across processes — with a
// one-line JSON body { token, pid, at }. Release deletes the file only when its
// token is ours; a missing or renamed lock is a no-op. A contended lock is
// polled until the timeout, then LockBusyError carries the lock path and the
// holder pid. A lock older than staleMs whose pid is dead is broken by renaming
// it to a unique name first (rename is atomic, so a breaker never deletes a
// lock it did not move); an empty or unparsable lock counts as stale by age
// only, never immediately — the holder may be mid-write. Two breakers can judge
// the same dead lock at once, and the slower one may then move the faster one's
// brand-new lock, so after the rename the moved file is compared with the text
// that was judged stale: only that one is swept, any other is put back.
//
// All timing pieces (clock, sleep, the three durations) are injectable so unit
// tests never wait real seconds, and so is the rename (the breaker race is
// otherwise a microsecond window). The lock file path is resolved through
// hookUnitsHome() at call time, so the env overrides apply as everywhere else.

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";

import { hookUnitsHome } from "./paths.js";

const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_STALE_MS = 30000;
const DEFAULT_POLL_MS = 25;

// Blocking sleep for the synchronous acquire loop (Node allows Atomics.wait on
// the main thread; this never runs in a browser).
function sleepSync(ms) {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export class LockBusyError extends Error {
  constructor(lockFile, holderPid, timeoutMs) {
    super(
      `the write lock ${lockFile} is held by another hook-units process` +
        (holderPid != null ? ` (holder pid ${holderPid})` : " (holder pid unknown)") +
        `; gave up after ${timeoutMs} ms and nothing was written`,
    );
    this.name = "LockBusyError";
    this.lockFile = lockFile;
    this.holderPid = holderPid;
  }
}

export function isLockBusyError(error) {
  return error instanceof LockBusyError;
}

// The lock file path for the current home, resolved at call time.
export function writeLockFile() {
  return join(hookUnitsHome(), "write.lock");
}

// What the acquire loop learns about a contended lock: "gone" (vanished, retry
// the create), "retryable" (live holder or too young to break, keep polling),
// or "breakable" (stale age and the holder pid is dead or absent).
function inspectLock(lockFile, { staleMs, clock }) {
  let ageMs;
  let text;
  try {
    ageMs = clock() - statSync(lockFile).mtimeMs;
    text = readFileSync(lockFile, "utf8");
  } catch {
    return "gone";
  }
  let pid = null;
  const line = text.trim();
  if (line !== "") {
    try {
      const doc = JSON.parse(line);
      if (Number.isInteger(doc?.pid)) pid = doc.pid;
    } catch {
      // unparsable: stale only by age, never by content
    }
  }
  // The text read with the judgement: a breaker compares it against the file
  // it moved, to tell the dead lock from a lock that took its place meanwhile.
  if (ageMs < staleMs) return { verdict: "retryable", pid, text };
  if (pid == null) return { verdict: "breakable", pid: null, text };
  try {
    process.kill(pid, 0);
    return { verdict: "retryable", pid, text }; // alive (EPERM also means alive)
  } catch (error) {
    if (error.code === "EPERM") return { verdict: "retryable", pid, text };
    return { verdict: "breakable", pid, text };
  }
}

// Put back a lock that a breaker moved by mistake. It only goes back while the
// path is vacant: a lock created there in the meantime belongs to a third
// process and stays, and the dispossessed holder's release is then a no-op on
// a token that is not its own.
function putBack(stale, lockFile) {
  if (!existsSync(lockFile)) {
    try {
      renameSync(stale, lockFile);
      return;
    } catch {
      // the path was taken again: nothing left to restore
    }
  }
  rmSync(stale, { force: true });
}

// Poll for the lock until it is acquired or the timeout fires. On a breakable
// lock, rename it to a unique stale name and retry the create immediately; the
// moved file is swept only when it is the lock that was judged stale.
function acquire(lockFile, { token, timeoutMs, staleMs, pollMs, clock, sleep, rename }) {
  mkdirSync(dirname(lockFile), { recursive: true });
  const deadline = clock() + timeoutMs;
  for (;;) {
    let fd;
    try {
      fd = openSync(lockFile, "wx");
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const state = inspectLock(lockFile, { staleMs, clock });
      if (state.verdict === "breakable") {
        const stale = `${lockFile}.stale-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}`;
        let moved = false;
        try {
          rename(lockFile, stale);
          moved = true;
        } catch {
          // another breaker won or the holder just released; keep polling
        }
        if (moved) {
          let movedText = null;
          try {
            movedText = readFileSync(stale, "utf8");
          } catch {
            // unreadable: not the text that was judged, put it back
          }
          if (movedText === state.text) {
            try {
              rmSync(stale, { force: true });
            } catch {
              // the create retry is what matters; a leftover stale file is inert
            }
          } else {
            putBack(stale, lockFile);
          }
          continue; // retry the create right away
        }
      }
      if (clock() >= deadline) {
        throw new LockBusyError(lockFile, state.pid, timeoutMs);
      }
      sleep(pollMs);
      continue;
    }
    try {
      const record = `${JSON.stringify({ token, pid: process.pid, at: new Date(clock()).toISOString() })}\n`;
      writeSync(fd, record, 0, "utf8");
    } finally {
      closeSync(fd);
    }
    return { file: lockFile, token };
  }
}

// Delete the lock only when its current token is ours; a missing, renamed or
// rewritten lock belongs to someone else and is left alone.
function release(handle) {
  let text;
  try {
    text = readFileSync(handle.file, "utf8");
  } catch {
    return;
  }
  let ours = false;
  const line = text.trim();
  if (line !== "") {
    try {
      ours = JSON.parse(line)?.token === handle.token;
    } catch {
      ours = false;
    }
  }
  if (ours) rmSync(handle.file, { force: true });
}

// Run fn (synchronous) while holding this home's write lock. fn's return value
// passes through; release runs in a finally even when fn throws.
export function withWriteLock(fn, { timeoutMs = DEFAULT_TIMEOUT_MS, staleMs = DEFAULT_STALE_MS, pollMs = DEFAULT_POLL_MS, clock = Date.now, sleep = sleepSync, rename = renameSync } = {}) {
  const lockFile = writeLockFile();
  const token = randomBytes(16).toString("hex");
  const handle = acquire(lockFile, { token, timeoutMs, staleMs, pollMs, clock, sleep, rename });
  try {
    return fn();
  } finally {
    release(handle);
  }
}
