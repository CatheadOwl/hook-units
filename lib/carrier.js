// Carrier files: the host hook configuration documents this tool writes into.
// Reading resolves the profile carrier for a scope, strips a UTF-8 BOM, parses
// the document and detects whether the file is already in the canonical format.
// Writing is race-guarded (re-read before write — the defence against writers
// that do not take the write lock, decision 0007) and atomic (temp file plus
// rename, no half-written files, no temp files left behind; the rename retries
// briefly on Windows scanner locks). The serialization is always
// JSON.stringify(doc, null, 2) + "\n", so a carrier already in that format
// keeps its foreign parts byte-identical and any other format is normalized on
// the first write.

import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { renderPath, userHome } from "./paths.js";

// The one serialization format this tool writes (registry-and-merge section 5).
export function serializeDoc(doc) {
  return `${JSON.stringify(doc, null, 2)}\n`;
}

import { isPlainObject } from "./util.js";

// Resolve and render the carrier file path for one profile and scope.
// Throws a clear error when the profile has no carrier for that scope.
export function carrierFile(profile, scope, { home, project } = {}) {
  const carrier = profile.config?.carriers?.[scope];
  if (!carrier) {
    throw new Error(`host "${profile.host}" declares no ${scope}-scope carrier`);
  }
  return resolve(renderPath(carrier.path, { home: home ?? userHome(), project }));
}

// RFC 6901 JSON pointer tokens with ~1 and ~0 unescaping.
function pointerTokens(pointer) {
  if (pointer !== "" && !pointer.startsWith("/")) {
    throw new Error(`a JSON pointer must be empty or start with "/": ${JSON.stringify(pointer)}`);
  }
  if (pointer === "") return [];
  return pointer
    .slice(1)
    .split("/")
    .map((token) => token.replaceAll("~1", "/").replaceAll("~0", "~"));
}

// The value at a JSON pointer; the empty pointer is the whole document.
export function pointerGet(doc, pointer) {
  let value = doc;
  for (const token of pointerTokens(pointer)) {
    if (!isPlainObject(value) && !Array.isArray(value)) return undefined;
    value = value[token];
  }
  return value;
}

// Set the value at a JSON pointer, creating plain-object intermediates on the
// way. Returns the document (or the value itself for the empty pointer).
export function pointerSet(doc, pointer, value) {
  const tokens = pointerTokens(pointer);
  if (tokens.length === 0) return value;
  let node = doc != null && typeof doc === "object" ? doc : {};
  for (let i = 0; i < tokens.length - 1; i++) {
    const token = tokens[i];
    if (!isPlainObject(node[token])) {
      if (node[token] !== undefined) {
        throw new Error(`cannot write through JSON pointer ${pointer}: "${token}" already holds a non-object value`);
      }
      node[token] = {};
    }
    node = node[token];
  }
  node[tokens[tokens.length - 1]] = value;
  return doc;
}

// Read the carrier for one profile and scope. A missing file reads as an empty
// round (exists: false) so a first apply can create it. `canonical` is true
// only when the canonical serialization reproduces the text exactly (BOM
// stripped before the comparison; `hadBom` records whether one was present).
export function readCarrier(profile, scope, options = {}) {
  const file = carrierFile(profile, scope, options);
  const carrier = profile.config?.carriers?.[scope];
  const hooksPointer = carrier?.hooksPointer ?? "";
  let text = null;
  let exists = true;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    exists = false;
  }
  if (!exists) {
    return {
      path: file,
      exists: false,
      hadBom: false,
      text: null,
      doc: null,
      hooks: undefined,
      hooksPointer,
      canonical: true,
    };
  }
  const hadBom = text.startsWith("\uFEFF");
  const body = hadBom ? text.slice(1) : text;
  let doc;
  try {
    doc = JSON.parse(body);
  } catch (error) {
    throw new Error(`carrier file ${file} is not valid JSON: ${error.message}`);
  }
  const canonical = serializeDoc(doc) === body;
  return {
    path: file,
    exists: true,
    hadBom,
    text,
    doc,
    hooks: pointerGet(doc, hooksPointer),
    hooksPointer,
    canonical,
  };
}

let tempCounter = 0;

// Rename retry for Windows scanners and indexers: they can hold a freshly
// written file for a moment and the rename fails with EPERM or EBUSY even
// though nothing is wrong with the write. The backoff grows from 25 ms to a
// 250 ms cap, at most 10 attempts (~1.6 s total); then the temp file is
// removed and the last error surfaces. Renaming onto a directory never
// succeeds by waiting, so that failure is not retried.
const RENAME_ATTEMPTS = 10;
const RENAME_BACKOFF_BASE_MS = 25;
const RENAME_BACKOFF_CAP_MS = 250;

// Blocking sleep for the synchronous retry loop.
function sleepSync(ms) {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// True when the rename failure looks like a Windows scanner lock and waiting
// could plausibly help: EPERM or EBUSY, with the target not being a directory
// (renaming onto a directory never succeeds, with or without patience).
function retryableRenameError(error, file) {
  if (error.code !== "EPERM" && error.code !== "EBUSY") return false;
  try {
    return !statSync(file).isDirectory();
  } catch {
    return true; // target missing: a plain rename race, worth waiting for
  }
}

// Write text atomically: temp file in the same directory, then rename over the
// target. On any failure the temp file is removed; it never survives. `rename`
// and `sleep` are injectable so tests can exercise the retry without waiting.
export function atomicWriteFile(file, text, { rename = renameSync, sleep = sleepSync } = {}) {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true });
  const temp = join(dir, `.${basename(file)}.hook-units-tmp-${process.pid}-${Date.now()}-${tempCounter++}`);
  let fd = null;
  try {
    fd = openSync(temp, "w");
    writeSync(fd, text, 0, "utf8");
  } finally {
    if (fd != null) closeSync(fd);
  }
  let lastError = null;
  for (let attempt = 0; attempt < RENAME_ATTEMPTS; attempt++) {
    try {
      rename(temp, file);
      return;
    } catch (error) {
      lastError = error;
      if (!retryableRenameError(error, file)) break;
      sleep(Math.min(RENAME_BACKOFF_CAP_MS, RENAME_BACKOFF_BASE_MS * 2 ** attempt));
    }
  }
  try {
    // The same scanner lock can hold the temp file; give it the same patience
    // before the rename error is surfaced.
    rmSync(temp, { force: true, maxRetries: RENAME_ATTEMPTS, retryDelay: RENAME_BACKOFF_BASE_MS });
  } catch {
    // the rename error is the one that matters
  }
  throw lastError;
}

// Write a carrier document. The race guard re-reads the file and compares it
// with the text captured at the start of the round; on any difference (or an
// appearance/disappearance of the file) nothing is written and { race: true }
// comes back. `normalized` is true when the original was not canonical, i.e.
// this write reformatted it.
export function writeCarrier(read, doc) {
  let current = null;
  let exists = true;
  try {
    current = readFileSync(read.path, "utf8");
  } catch {
    exists = false;
  }
  if (exists !== read.exists || (exists && current !== read.text)) {
    return { race: true, normalized: false, path: read.path };
  }
  atomicWriteFile(read.path, serializeDoc(doc));
  return { race: false, normalized: !read.canonical, path: read.path };
}
