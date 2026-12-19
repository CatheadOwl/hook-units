import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scanner = path.join(root, "scripts", "check-public-surface.mjs");

function runScanner(...args) {
  return spawnSync(process.execPath, [scanner, ...args], { cwd: root, encoding: "utf8" });
}

test("publication-surface scan passes", () => {
  const result = runScanner();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\[public-surface\] ok:/);
  assert.equal(result.stderr, "");
});

test("release scan passes with the selected license", () => {
  const result = runScanner("--release");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\[public-surface\] ok:.*for release/);
  assert.equal(result.stderr, "");
});

