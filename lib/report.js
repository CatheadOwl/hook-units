// Versioned CLI report helpers. Reports are part of the public orchestration
// protocol, so production validates their shape without a runtime dependency.

export const REPORT_SCHEMAS = {
  error: "hook-units/error-report@1",
  check: "hook-units/check-report@1",
  plan: "hook-units/plan-report@1",
  apply: "hook-units/apply-report@1",
  remove: "hook-units/remove-report@1",
  list: "hook-units/list-report@1",
  converge: "hook-units/converge-report@1",
};

const OPERATIONS = new Set(["check", "plan", "apply", "remove", "list", "converge", "profile", "cli"]);
const LEVELS = new Set(["info", "warning", "error"]);
const SCHEMA_OPERATIONS = new Map([
  [REPORT_SCHEMAS.check, "check"],
  [REPORT_SCHEMAS.plan, "plan"],
  [REPORT_SCHEMAS.apply, "apply"],
  [REPORT_SCHEMAS.remove, "remove"],
  [REPORT_SCHEMAS.list, "list"],
  [REPORT_SCHEMAS.converge, "converge"],
]);
const KNOWN_SCHEMAS = new Set(Object.values(REPORT_SCHEMAS));
const REQUIRED_PAYLOADS = new Map([
  ["check", []],
  ["plan", ["changes", "conflicts"]],
  ["apply", ["changes", "conflicts"]],
  ["remove", ["changes", "conflicts"]],
  ["list", ["rows"]],
  ["converge", ["results", "summary"]],
]);

export function target(host, scope, project = null) {
  return {
    host: String(host),
    scope: scope === "project" ? "project" : scope === "user" ? "user" : String(scope),
    project: project == null ? null : String(project),
  };
}

export function skippedTarget(host, scope, project, reason) {
  return { ...target(host, scope, project), reason: String(reason) };
}

export function uniqueTargets(items) {
  const seen = new Set();
  const out = [];
  for (const item of items ?? []) {
    const key = JSON.stringify(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

export function emptyTargetMeta() {
  return { requestedTargets: [], effectiveTargets: [], skippedTargets: [] };
}

export function validateReport(report) {
  const errors = [];
  const fail = (path, message) => errors.push(`${path}: ${message}`);
  if (!isObject(report)) {
    return ["report: must be an object"];
  }
  if (typeof report.schema !== "string" || report.schema.length === 0) fail("schema", "must be a non-empty string");
  else if (!KNOWN_SCHEMAS.has(report.schema)) fail("schema", `unknown report schema ${report.schema}`);
  if (!OPERATIONS.has(report.operation)) fail("operation", "must be a known operation");
  if (SCHEMA_OPERATIONS.has(report.schema) && report.operation !== SCHEMA_OPERATIONS.get(report.schema)) {
    fail("operation", `must be ${SCHEMA_OPERATIONS.get(report.schema)} for ${report.schema}`);
  }
  if (!['ok', 'error'].includes(report.status)) fail('status', 'must be ok or error');
  const errorSchema = report.schema === REPORT_SCHEMAS.error;
  if (report.status === 'error' && !errorSchema) fail('schema', 'error status requires hook-units/error-report@1');
  if (errorSchema && report.status !== 'error') fail('status', 'hook-units/error-report@1 requires error status');
  if (report.status === 'error' && report.error === undefined) fail('error', 'error status requires error');
  if (report.status === 'ok' && report.error !== undefined) fail('error', 'ok status must not include error');
  const requiredPayloads = SCHEMA_OPERATIONS.has(report.schema)
    ? REQUIRED_PAYLOADS.get(SCHEMA_OPERATIONS.get(report.schema)) ?? []
    : [];
  for (const key of requiredPayloads) if (report[key] === undefined) fail(key, `is required for ${report.operation} reports`);
  if (!Array.isArray(report.manifests) || report.manifests.some((file) => typeof file !== 'string')) {
    fail('manifests', 'must be an array of strings');
  }
  for (const key of ["requestedTargets", "effectiveTargets", "skippedTargets"]) {
    if (!Array.isArray(report[key])) {
      fail(key, "must be an array");
      continue;
    }
    report[key].forEach((item, index) => validateTarget(item, `${key}[${index}]`, fail, key === "skippedTargets"));
  }
  if (!Array.isArray(report.verdicts)) fail("verdicts", "must be an array");
  else report.verdicts.forEach((item, index) => validateVerdict(item, `verdicts[${index}]`, fail));

  if (report.error !== undefined) {
    if (!isObject(report.error)) fail("error", "must be an object");
    else {
      if (typeof report.error.code !== "string" || report.error.code.length === 0) fail("error.code", "must be a non-empty string");
      if (typeof report.error.message !== "string" || report.error.message.length === 0) fail("error.message", "must be a non-empty string");
    }
  }
  if (report.changes !== undefined) {
    if (!Array.isArray(report.changes)) fail("changes", "must be an array");
    else report.changes.forEach((item, index) => validateChange(item, `changes[${index}]`, fail));
  }
  if (report.conflicts !== undefined) {
    if (!Array.isArray(report.conflicts)) fail("conflicts", "must be an array");
    else report.conflicts.forEach((item, index) => validateConflict(item, `conflicts[${index}]`, fail));
  }
  if (report.rows !== undefined) {
    if (!Array.isArray(report.rows)) fail("rows", "must be an array");
    else report.rows.forEach((item, index) => validateRow(item, `rows[${index}]`, fail));
  }
  if (report.results !== undefined) {
    if (!Array.isArray(report.results)) fail("results", "must be an array");
    else report.results.forEach((item, index) => validateResult(item, `results[${index}]`, fail));
  }
  if (report.summary !== undefined && !isObject(report.summary)) fail("summary", "must be an object");
  return errors;
}

export function makeErrorReport(operation, code, message) {
  return {
    schema: REPORT_SCHEMAS.error,
    operation: OPERATIONS.has(operation) ? operation : "cli",
    status: "error",
    ...emptyTargetMeta(),
    manifests: [],
    verdicts: [],
    error: { code: String(code), message: String(message) },
  };
}

export function assertReport(report) {
  const errors = validateReport(report);
  if (errors.length > 0) throw new Error(`report-invalid: ${errors.join("; ")}`);
  return report;
}

function validateTarget(item, label, fail, withReason) {
  if (!isObject(item)) {
    fail(label, "must be an object");
    return;
  }
  if (typeof item.host !== "string" || item.host.length === 0) fail(`${label}.host`, "must be a non-empty string");
  if (!(["user", "project", "*"].includes(item.scope))) fail(`${label}.scope`, "must be user, project or *");
  if (!(item.project === null || typeof item.project === "string")) fail(`${label}.project`, "must be a string or null");
  if (withReason && (typeof item.reason !== "string" || item.reason.length === 0)) fail(`${label}.reason`, "must be a non-empty string");
}

function validateVerdict(item, label, fail) {
  if (!isObject(item)) {
    fail(label, "must be an object");
    return;
  }
  for (const key of ["unit", "host", "level", "code", "message"]) {
    if (typeof item[key] !== "string") fail(`${label}.${key}`, "must be a string");
  }
  if (typeof item.level === "string" && !LEVELS.has(item.level)) fail(`${label}.level`, "has an unknown level");
}

function validateChange(item, label, fail) {
  if (!isObject(item)) {
    fail(label, "must be an object");
    return;
  }
  for (const key of ["unit", "host", "scope", "action"]) if (typeof item[key] !== "string") fail(`${label}.${key}`, "must be a string");
  if (typeof item.action === "string" && !["add", "update", "remove", "keep"].includes(item.action)) fail(`${label}.action`, "has an unknown action");
}

function validateConflict(item, label, fail) {
  if (!isObject(item)) {
    fail(label, "must be an object");
    return;
  }
  for (const key of ["unit", "host", "scope", "kind", "message"]) if (typeof item[key] !== "string") fail(`${label}.${key}`, "must be a string");
}

function validateRow(item, label, fail) {
  if (!isObject(item)) {
    fail(label, "must be an object");
    return;
  }
  for (const key of ["unit", "host", "scope", "state"]) if (typeof item[key] !== "string") fail(`${label}.${key}`, "must be a string");
  for (const key of ["desired", "live", "base"]) if (typeof item[key] !== "boolean") fail(`${label}.${key}`, "must be a boolean");
}

function validateResult(item, label, fail) {
  if (!isObject(item)) {
    fail(label, "must be an object");
    return;
  }
  for (const key of ["manifest", "scope"]) if (typeof item[key] !== "string") fail(`${label}.${key}`, "must be a string");
  if (typeof item.scope === "string" && !["user", "project"].includes(item.scope)) fail(`${label}.scope`, "must be user or project");
  if (!Array.isArray(item.hosts) || item.hosts.some((host) => typeof host !== "string")) fail(`${label}.hosts`, "must be an array of strings");
  for (const key of ["verdicts", "changes", "conflicts"]) if (!Array.isArray(item[key])) fail(`${label}.${key}`, "must be an array");
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
