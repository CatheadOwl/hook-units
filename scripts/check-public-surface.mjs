// Publication-surface gate. It deliberately uses only Node built-ins so the
// check can run before installing development dependencies.
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const surfaceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const releaseMode = process.argv.includes("--release");
const errors = [];
const warnings = [];

const allowedTopLevel = new Set([
  ".github",
  ".gitignore",
  "bin",
  "CHANGELOG.md",
  "CONTRIBUTING.md",
  "docs",
  "LICENSE",
  "lib",
  "package-lock.json",
  "package.json",
  "profiles",
  "README.md",
  "schema",
  "scripts",
  "SECURITY.md",
  "selftest",
  "test",
]);

const requiredFiles = [
  "README.md",
  "LICENSE",
  "package.json",
  "package-lock.json",
  "bin/cli.js",
  "scripts/check-public-surface.mjs",
];

const forbiddenPathPatterns = [
  /(^|\/)AGENTS\.md$/i,
  /(^|\/)TODO(?:\/|$)/i,
  /(^|\/)\.todo-board(?:\/|$)/i,
  /(^|\/)rust(?:\/|$)/i,
  /(^|\/)docs\/(?:research|decisions|knowledge)(?:\/|$)/i,
  /(^|\/)test\/fixtures\/live(?:\/|$)/i,
];

const forbiddenContentPatterns = [
  /[A-Za-z]:[\\/]Users[\\/][^\s"'`]+/i,
  /[A-Za-z]:[\\/]Document[\\/]Projects[\\/][^\s"'`]+/i,
  /[A-Za-z]:[\\/]Documents[\\/][^\s"'`]+/i,
  /\/(?:Users|home)\/[^\s"'`]+/i,
  /\/mnt\/[A-Za-z]\/[^\s"'`]+/i,
  /\bo0lbh\b/i,
  /(?:^|[\\/])docs[\\/](?:research|decisions|knowledge)(?:[\\/]|$)/i,
  /(?:^|[\\/])owner-instructions(?:[\\/]|$)/i,
];
const workflowActionPattern = /^\s*-\s+uses:\s*([^#\s]+)\s*(?:#.*)?$/gm;

function relative(file) {
  return path.relative(surfaceRoot, file).split(path.sep).join("/");
}

function walk(directory) {
  const entries = readdirSync(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...walk(full));
    else files.push(full);
  }
  return files;
}

function fail(message) {
  errors.push(message);
}

for (const file of requiredFiles) {
  try {
    if (!statSync(path.join(surfaceRoot, file)).isFile()) fail(`required file is not a file: ${file}`);
  } catch {
    fail(`required file is missing: ${file}`);
  }
}

const files = walk(surfaceRoot);
for (const file of files) {
  const rel = relative(file);
  const top = rel.split("/")[0];
  if (!allowedTopLevel.has(top)) fail(`file is outside the publication allowlist: ${rel}`);
  if (forbiddenPathPatterns.some((pattern) => pattern.test(rel))) {
    fail(`forbidden path in publication surface: ${rel}`);
  }
  if (rel.startsWith("docs/") && !rel.startsWith("docs/spec/")) {
    fail(`only docs/spec is publishable: ${rel}`);
  }

  // Do not scan this file's own pattern table. The table names the rules and
  // therefore necessarily contains examples of the strings it rejects.
  if (rel === "scripts/check-public-surface.mjs") continue;
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    continue;
  }
  for (const pattern of forbiddenContentPatterns) {
    if (pattern.test(text)) {
      fail(`forbidden local or internal reference in ${rel}: ${pattern}`);
      break;
    }
  }
  if (rel.startsWith(".github/workflows/")) {
    for (const match of text.matchAll(workflowActionPattern)) {
      const reference = match[1];
      const at = reference.lastIndexOf("@");
      const sha = at === -1 ? "" : reference.slice(at + 1);
      if (!/^[0-9a-f]{40}$/i.test(sha)) {
        fail(`workflow action must be pinned to a full commit SHA in ${rel}: ${reference}`);
      }
    }
  }
}

let packageJson;
try {
  packageJson = JSON.parse(readFileSync(path.join(surfaceRoot, "package.json"), "utf8"));
} catch (error) {
  fail(`package.json is not valid JSON: ${error.message}`);
}

if (packageJson != null) {
  if (packageJson.name !== "hook-units") fail(`package name must be hook-units, got ${JSON.stringify(packageJson.name)}`);
  if (packageJson.engines?.node !== ">=22") fail("package.json must declare Node.js >=22");
  if (packageJson.license === "UNLICENSED" || packageJson.license == null) {
    if (releaseMode) fail("a real SPDX license is required for --release");
    else warnings.push("LICENSE is still a placeholder; choose a real SPDX license before release");
  }
}

let license = null;
try {
  license = readFileSync(path.join(surfaceRoot, "LICENSE"), "utf8");
} catch (error) {
  fail(`LICENSE is not readable: ${error.message}`);
}
if (license != null && /license placeholder|not a license grant|has not selected/i.test(license)) {
  if (releaseMode) fail("LICENSE is a placeholder; choose the public license before release");
  else warnings.push("LICENSE is a placeholder");
}

for (const warning of warnings) console.warn(`[public-surface] warning: ${warning}`);
if (errors.length > 0) {
  for (const error of errors) console.error(`[public-surface] error: ${error}`);
  process.exitCode = 1;
} else {
  console.log(`[public-surface] ok: ${files.length} files checked${releaseMode ? " for release" : ""}`);
}

