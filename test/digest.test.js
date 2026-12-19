import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { computeContentDigest, digestValue, unitContentDigest } from "../lib/digest.js";

function providerFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hook-units-digest-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "hook.mjs"), "export default 1;\n");
  return dir;
}

test("digestValue is stable across object key order and keeps array order", () => {
  assert.equal(digestValue({ b: 2, a: 1 }), digestValue({ a: 1, b: 2 }));
  assert.notEqual(digestValue({ values: [1, 2] }), digestValue({ values: [2, 1] }));
});

test("content digest covers manifest, declared provider files, and each unit", (t) => {
  const providerDir = providerFixture(t);
  const manifest = {
    formatVersion: 1,
    provider: "digest-provider",
    units: [
      { id: "digest-provider/check", event: "PreToolUse", run: ["{node}", "{provider}/hook.mjs"] },
    ],
  };
  const first = computeContentDigest(manifest, providerDir);
  assert.match(first.manifest, /^sha256:[0-9a-f]{64}$/);
  assert.match(first.provider, /^sha256:[0-9a-f]{64}$/);
  assert.match(first.units["digest-provider/check"], /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(unitContentDigest(first, "digest-provider/check"), {
    algorithm: "sha256",
    manifest: first.manifest,
    provider: first.provider,
    unit: first.units["digest-provider/check"],
  });

  // Unrelated generated files do not affect the declared provider summary.
  fs.writeFileSync(path.join(providerDir, "generated.log"), "runtime output\n");
  const withGeneratedFile = computeContentDigest(manifest, providerDir);
  assert.equal(withGeneratedFile.provider, first.provider);

  fs.writeFileSync(path.join(providerDir, "hook.mjs"), "export default 2;\n");
  const changedProvider = computeContentDigest(manifest, providerDir);
  assert.notEqual(changedProvider.provider, first.provider);
  assert.notEqual(changedProvider.units["digest-provider/check"], first.units["digest-provider/check"]);

  const changedUnit = computeContentDigest({ ...manifest, units: [{ ...manifest.units[0], timeoutMs: 2000 }] }, providerDir);
  assert.equal(changedUnit.provider, changedProvider.provider);
  assert.notEqual(changedUnit.manifest, changedProvider.manifest);
  assert.notEqual(changedUnit.units["digest-provider/check"], changedProvider.units["digest-provider/check"]);
});

