// Provider process launch, timeout and process-tree kill.
import { spawn } from "node:child_process";

export const IO_CAP_BYTES = 10 * 1024 * 1024;
const KILL_GRACE_MS = 5000;

function errorMessage(error) {
  return error?.message ?? String(error);
}

function joinChunks(parts) {
  return Buffer.concat(parts).toString("utf8");
}

function appendCapped(parts, length, chunk) {
  const remaining = IO_CAP_BYTES - length;
  if (remaining <= 0) return length;
  const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  const take = Math.min(remaining, buffer.length);
  parts.push(buffer.subarray(0, take));
  return length + take;
}

// Node child_process docs: .bat/.cmd files are not executable without a
// terminal, so cmd.exe is spawned and passed the whole command line
// (`cmd.exe /d /s /c "<command line>"`, the form child_process.exec uses
// internally). Filenames or arguments containing spaces need quoting.
function quoteForCmd(arg) {
  if (arg === "") return '""';
  return /[\s"]/.test(arg) ? `"${arg.replace(/"/g, '""')}"` : arg;
}

function buildCommand(cmd, platform) {
  const usesCmdWrapper =
    platform === "win32" && typeof cmd[0] === "string" && /\.(cmd|bat)$/i.test(cmd[0]);
  if (!usesCmdWrapper) return { file: cmd[0], args: cmd.slice(1), usesCmdWrapper };
  const commandLine = cmd.map(quoteForCmd).join(" ");
  return {
    file: process.env.comspec || "cmd.exe",
    args: ["/d", "/s", "/c", `"${commandLine}"`],
    usesCmdWrapper,
  };
}

function killTree(child, platform) {
  const pid = child.pid;
  if (pid == null) return;
  if (platform === "win32") {
    // taskkill /T walks the whole process tree, /F forces termination.
    const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    killer.on("error", () => {});
  } else {
    // The child runs detached, so it leads its own process group.
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    }
  }
}

/**
 * Run the provider command. Resolves with
 * { exit, stdout, stderr, timedOut, spawnError } and never rejects.
 * Captured stdout/stderr are each capped at IO_CAP_BYTES.
 */
export function runProvider({ cmd, cwd, env, timeoutMs, stdinData, platform = process.platform, clock = Date.now }) {
  return new Promise((resolve) => {
    const started = clock();
    let child;
    const { file, args, usesCmdWrapper } = buildCommand(cmd, platform);
    try {
      child = spawn(file, args, {
        cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsVerbatimArguments: usesCmdWrapper,
        windowsHide: true,
        detached: platform !== "win32",
      });
    } catch (error) {
      resolve({ exit: null, stdout: "", stderr: "", timedOut: false, spawnError: errorMessage(error) });
      return;
    }

    const stdoutParts = [];
    const stderrParts = [];
    let stdoutLen = 0;
    let stderrLen = 0;
    let exit = null;
    let timedOut = false;
    let spawnError = null;
    let settled = false;
    let graceTimer = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      resolve({
        exit,
        stdout: joinChunks(stdoutParts),
        stderr: joinChunks(stderrParts),
        timedOut,
        spawnError,
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child, platform);
      graceTimer = setTimeout(finish, KILL_GRACE_MS);
    }, Math.max(0, timeoutMs - (clock() - started)));

    child.on("error", (error) => {
      spawnError = errorMessage(error);
    });
    child.stdout?.on("data", (chunk) => {
      stdoutLen = appendCapped(stdoutParts, stdoutLen, chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderrLen = appendCapped(stderrParts, stderrLen, chunk);
    });
    child.on("close", (code) => {
      exit = code;
      finish();
    });

    child.stdin?.on("error", () => {
      // EPIPE when the provider exits before reading all input; classification
      // proceeds on exit code and captured output.
    });
    try {
      if (stdinData == null) {
        child.stdin?.end();
      } else {
        child.stdin?.write(stdinData);
        child.stdin?.end();
      }
    } catch {
      // stdin failures are surfaced through the provider's own output/exit
    }
  });
}
