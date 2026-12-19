// Entry rendering: one unit on one host becomes the host hook entry that
// invokes this project's runtime entry (registry-and-merge section 2: identity
// is the invocation). Branches only on host-profile categories.
import { validateForHost, unitShapeProblems, effectiveUnit } from "./validate.js";

// Margin added to every unit's timeoutMs to cover the entry process itself.
export const ENTRY_OVERHEAD_MS = 2000;

// Validate for the host, then render the host entry (host-profile section 3).
// ctx: { cliPath, nodePath, scope, anchors?, platform? } — anchors are the
// user-configured placeholder anchors known at landing time; platform defaults
// to process.platform and exists so tests can exercise both quoting rules.
export function compileUnit(unit, provider, profile, ctx) {
  const shape = unitShapeProblems(unit);
  const verdicts = shape.map((message) => ({
    unit: typeof unit?.id === "string" ? unit.id : "<unknown>",
    host: profile.host,
    level: "error",
    code: "schema-invalid",
    message,
  }));
  const hostResult = validateForHost(unit, provider, profile, {
    scope: ctx.scope,
    anchors: ctx.anchors,
  });
  verdicts.push(...hostResult.verdicts);

  const event = hostResult.event;
  const matcher = hostResult.matcher;
  if (verdicts.some((v) => v.level === "error")) {
    return { verdicts, event, matcher, entry: null };
  }
  const u = effectiveUnit(unit, profile.host);
  if (u.enabled === false) {
    return { verdicts, event, matcher, entry: null };
  }

  for (const message of shellSpellingProblems(entryArgv(u, profile, ctx), profile.config.entry.exec, ctx.platform ?? process.platform)) {
    verdicts.push({
      unit: u.id,
      host: profile.host,
      level: "error",
      code: "policy-unexpressible",
      message,
    });
  }
  if (verdicts.some((v) => v.level === "error")) {
    return { verdicts, event, matcher, entry: null };
  }

  const entry = renderEntry(u, profile, ctx);

  // The rendered entry must stay inside the host's accepted key set; anything
  // else is a bug in this project, not in the unit.
  const typeValue = profile.config.entry.type?.value;
  const allowed =
    (typeValue != null ? profile.config.entry.allowedKeysByType?.[typeValue] : null) ??
    profile.config.entry.allowedKeys;
  const extra = Object.keys(entry).filter((k) => !allowed.includes(k));
  if (extra.length > 0) {
    verdicts.push({
      unit: u.id,
      host: profile.host,
      level: "error",
      code: "schema-invalid",
      message: `internal rendering error: rendered keys not accepted by the host profile: ${extra.join(", ")}`,
    });
    return { verdicts, event, matcher, entry: null };
  }
  return { verdicts, event, matcher, entry };
}

// The unit id when the entry's command/args encode
// `exec --host <host> --unit <id>` for this profile's host, else null.
export function parseOwnEntry(entry, profile) {
  if (typeof entry !== "object" || entry === null) return null;
  const exec = profile.config?.entry?.exec;
  if (!exec) return null;
  let tokens;
  if (exec.form === "argv") {
    if (typeof entry[exec.commandKey] !== "string" || !Array.isArray(entry[exec.argsKey])) return null;
    tokens = entry[exec.argsKey].map(String);
  } else {
    if (typeof entry[exec.commandKey] !== "string") return null;
    tokens = splitShellWords(entry[exec.commandKey]);
  }
  for (let i = 0; i + 4 < tokens.length + 1; i++) {
    if (
      tokens[i] === "exec" &&
      tokens[i + 1] === "--host" &&
      tokens[i + 2] === profile.host &&
      tokens[i + 3] === "--unit" &&
      tokens[i + 4] != null
    ) {
      return tokens[i + 4];
    }
  }
  return null;
}

// The interpreter token (argv[0]) of an entry whose invocation parseOwnEntry
// reads: the command key for the argv form, the first word of the command
// string for the shell form. Null when the entry has no command.
export function interpreterOf(entry, profile) {
  if (typeof entry !== "object" || entry === null) return null;
  const exec = profile.config?.entry?.exec;
  if (!exec || typeof entry[exec.commandKey] !== "string") return null;
  if (exec.form === "argv") return entry[exec.commandKey];
  return splitShellWords(entry[exec.commandKey])[0] ?? null;
}

// A copy of the entry with its interpreter token replaced by `interpreter`;
// the entry itself when the token already is that spelling. Only comparisons
// see the copy (lib/interpreter.js): nothing here reaches a carrier.
export function withInterpreter(entry, profile, interpreter, platform = process.platform) {
  if (interpreterOf(entry, profile) === interpreter) return entry;
  const exec = profile.config.entry.exec;
  const out = { ...entry };
  if (exec.form === "argv") {
    out[exec.commandKey] = interpreter;
    return out;
  }
  const tokens = splitShellWords(entry[exec.commandKey]);
  tokens[0] = interpreter;
  out[exec.commandKey] = renderShellCommand(tokens, quotingRules(exec, platform));
  return out;
}

// The shell quoting rules of a profile's exec spec for the platform at hand.
function quotingRules(spec, platform) {
  const quoting = spec.quoting ?? {};
  return platform === "win32" ? (quoting.win32 ?? "cmd") : (quoting.posix ?? "sh");
}

// A word that needs no quotes to parse the same way in cmd.exe and in
// PowerShell: letters, digits and path punctuation.
const BARE_SAFE = /^[A-Za-z0-9\\/:.+_-]+$/;
// Inside double quotes cmd.exe still expands %VAR% and !VAR!, and PowerShell
// still expands $ and the backtick and reads " as the closing quote.
const NOT_SAME_IN_DOUBLE_QUOTES = /["%$`!\r\n]/;

// The command name for a string that must parse in both cmd.exe and
// PowerShell: a quoted name is a string, not a call, in PowerShell, and the
// call operator is a separator in cmd.exe, so the name is never quoted. An
// absolute interpreter path that would need quotes is spelled by its bare file
// name and left to the host's hook-time PATH.
function bareCommandName(token) {
  if (BARE_SAFE.test(token)) return token;
  const base = token.split(/[\\/]/).pop();
  return BARE_SAFE.test(base) ? base : token;
}

function canSpellForBothShells(token) {
  return BARE_SAFE.test(token) || !NOT_SAME_IN_DOUBLE_QUOTES.test(token);
}

// The spelling itself; a token that cannot be spelled comes back unquoted, so
// a comparison copy stays faithful. compileUnit refuses such a unit before
// rendering an entry.
function spellForBothShells(token) {
  return canSpellForBothShells(token) && !BARE_SAFE.test(token) ? `"${token}"` : token;
}

// What stops argv from being spelled as a command string for the profile's
// rule; empty when it can be. Only the cmd+powershell rule can fail: the
// one-shell rules always find a quoting.
export function shellSpellingProblems(argv, spec, platform = process.platform) {
  if (spec.form !== "shell" || quotingRules(spec, platform) !== "cmd+powershell") return [];
  const problems = [];
  argv.forEach((token, index) => {
    if (index === 0) {
      if (bareCommandName(token) === token && !BARE_SAFE.test(token)) {
        problems.push(`the interpreter "${token}" cannot be spelled as an unquoted command name for cmd.exe and PowerShell`);
      }
      return;
    }
    if (!canSpellForBothShells(token)) {
      problems.push(`"${token}" carries a character that cmd.exe and PowerShell read differently inside double quotes`);
    }
  });
  return problems;
}

// The argv behind every entry this project lands.
function entryArgv(u, profile, ctx) {
  return [ctx.nodePath, ctx.cliPath, "exec", "--host", profile.host, "--unit", u.id];
}

function renderEntry(u, profile, ctx) {
  const spec = profile.config.entry;
  const out = {};
  if (spec.type) out[spec.type.field] = spec.type.value;
  const argv = entryArgv(u, profile, ctx);
  if (spec.exec.form === "argv") {
    out[spec.exec.commandKey] = argv[0];
    out[spec.exec.argsKey] = argv.slice(1);
  } else {
    out[spec.exec.commandKey] = renderShellCommand(argv, quotingRules(spec.exec, ctx.platform ?? process.platform));
  }
  const total = u.timeoutMs + ENTRY_OVERHEAD_MS;
  out[spec.timeout.field] = spec.timeout.unit === "ms" ? total : Math.ceil(total / 1000);
  if (spec.enable) out[spec.enable.field] = true;
  const failure = spec.failure;
  if (failure && u.onError === "block" && failure.blockableEvents.includes(u.event)) {
    out[failure.field] = failure.block;
  }
  if (spec.label) out[spec.label.field] = u.id;
  return out;
}

// Render one command string from the argv, per the profile's quoting rules.
function renderShellCommand(argv, rules) {
  if (rules === "cmd+powershell") {
    return argv
      .map((token, index) => spellForBothShells(index === 0 ? bareCommandName(token) : token))
      .join(" ");
  }
  if (rules === "powershell") {
    // A quoted executable path needs the call operator to run at all.
    const tokens = argv.map(quotePowerShell);
    const prefix = tokens[0].startsWith("'") ? "& " : "";
    return prefix + tokens.join(" ");
  }
  const quote = rules === "cmd" ? quoteCmd : quoteSh;
  return argv.map(quote).join(" ");
}

// PowerShell: bare path-like tokens, single-quoted everything else with inner
// quotes doubled.
function quotePowerShell(token) {
  if (/^[A-Za-z0-9\-_.\/:@]+$/.test(token)) return token;
  return `'${token.replace(/'/g, "''")}'`;
}

// cmd.exe: double-quote tokens containing whitespace or shell metacharacters;
// inner double quotes are doubled (documented cmd behavior).
function quoteCmd(token) {
  if (!/[\s&|^<>%;=]/.test(token)) return token;
  return `"${token.replace(/"/g, '""')}"`;
}

// POSIX sh: single-quote anything with characters outside the safe set.
function quoteSh(token) {
  if (/^[A-Za-z0-9_\-.,:/@%^+=]+$/.test(token)) return token;
  return `'${token.replace(/'/g, "'\\''")}'`;
}

// Split a command string into words, honoring double quotes (cmd and sh) and
// single quotes (sh). Good enough for the fixed shape this project renders.
function splitShellWords(input) {
  const tokens = [];
  let current = "";
  let hasToken = false;
  let quote = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (quote === '"' && ch === "\\" && i + 1 < input.length && /["\\]/.test(input[i + 1])) {
        current += input[++i];
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
    } else if (ch === " " || ch === "\t") {
      if (hasToken) tokens.push(current);
      current = "";
      hasToken = false;
    } else {
      current += ch;
      hasToken = true;
    }
  }
  if (hasToken) tokens.push(current);
  return tokens;
}
