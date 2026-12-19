// Spawns a long-lived grandchild, records its pid, then hangs so the shim's
// timeout kills the whole tree.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

const pidFile = process.argv[2];
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
writeFileSync(pidFile, String(child.pid));
setTimeout(() => {}, 60000);
