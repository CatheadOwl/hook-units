// Shared helpers for the runtime test suites. Test-only; not runtime code.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = path.resolve(fileURLToPath(import.meta.url), "..", "..", "..", "..");
export const runtimeDir = path.join(repoRoot, "lib", "runtime");
export const profilesDir = path.join(repoRoot, "test", "fixtures", "runtime", "profiles");
export const providersDir = path.join(repoRoot, "test", "fixtures", "runtime", "providers");
export const codexSchemaDir = path.join(repoRoot, "test", "fixtures", "runtime", "codex-schema");

export function loadProfile(name) {
  return JSON.parse(fs.readFileSync(path.join(profilesDir, `${name}.json`), "utf8"));
}

export function provider(name) {
  return path.join(providersDir, name);
}

export function makeUnit(overrides = {}) {
  return {
    id: "test-provider/test-unit",
    event: "PreToolUse",
    run: [],
    timeoutMs: 10000,
    onError: "continue",
    protocol: "general",
    ...overrides,
  };
}

export function resolverFor(unit, providerDir = "D:/provider/dir") {
  return async () => ({ unit, providerDir });
}

export function makeStreams() {
  const outChunks = [];
  const errChunks = [];
  return {
    stdout: { write(chunk) { outChunks.push(chunk); } },
    stderr: { write(chunk) { errChunks.push(chunk); } },
    out() { return outChunks.join(""); },
    err() { return errChunks.join(""); },
  };
}

export function outJson(streams) {
  return JSON.parse(streams.out());
}

/** Host env for provider runs: real env minus variables the tests control. */
export function hostEnv(extra = {}) {
  const env = { ...process.env };
  delete env.CLAUDE_PROJECT_DIR;
  delete env.OUT;
  delete env.ECHO_EXIT;
  delete env.ECHO_STDERR;
  return { ...env, ...extra };
}

// --- hand-written JSON Schema check (no Ajv at runtime) ---------------------

function resolveSchemaNode(node, root) {
  let current = node;
  while (current && Array.isArray(current.allOf)) current = current.allOf[0];
  if (current && typeof current.$ref === "string") {
    const segments = current.$ref.split("/").filter((part) => part && part !== "#");
    let target = root;
    for (const segment of segments) target = target[segment];
    return resolveSchemaNode(target, root);
  }
  return current ?? {};
}

export function assertSchemaValid(value, schemaName, schema = null, label = "output", root = null) {
  const doc = root ?? schema ?? JSON.parse(fs.readFileSync(path.join(codexSchemaDir, `${schemaName}.command.output.schema.json`), "utf8"));
  const def = resolveSchemaNode(schema ?? doc, doc);
  const types = Array.isArray(def.type) ? def.type : [def.type ?? "object"];
  if (def.enum) {
    if (!def.enum.includes(value)) throw new Error(`${label}: ${JSON.stringify(value)} not in enum ${JSON.stringify(def.enum)}`);
    return;
  }
  if (def.const !== undefined) {
    if (value !== def.const) throw new Error(`${label}: expected const ${JSON.stringify(def.const)}, got ${JSON.stringify(value)}`);
    return;
  }
  if (types.includes("string")) {
    if (typeof value !== "string") throw new Error(`${label}: expected string, got ${typeof value}`);
    return;
  }
  if (types.includes("boolean")) {
    if (typeof value !== "boolean") throw new Error(`${label}: expected boolean, got ${typeof value}`);
    return;
  }
  if (types.includes("object")) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(`${label}: expected object, got ${JSON.stringify(value)}`);
    }
    const properties = def.properties ?? {};
    if (def.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!(key in properties)) throw new Error(`${label}: key "${key}" is not allowed by the schema`);
      }
    }
    for (const [key, propertySchema] of Object.entries(properties)) {
      if (key in value) assertSchemaValid(value[key], schemaName, propertySchema, `${label}.${key}`, doc);
    }
    for (const required of def.required ?? []) {
      if (!(required in value)) throw new Error(`${label}: missing required key "${required}"`);
    }
  }
}
