// The per-carrier receipt: <carrier file>.hook-units-base. It records, per unit
// id, the last entry both sides accepted (applied), whether the id is managed
// by this tool, and whether the live entry is in conflict. A missing file is
// the empty receipt; a version other than 2 or a different tool is refused.

import { readFileSync } from "node:fs";

import { atomicWriteFile } from "./carrier.js";

export function receiptFileFor(carrierPath) {
  return `${carrierPath}.hook-units-base`;
}

export function emptyReceipt() {
  return { version: 2, tool: "hook-units", ids: {} };
}

export function readReceipt(carrierPath) {
  const file = receiptFileFor(carrierPath);
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return emptyReceipt();
  }
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (error) {
    throw new Error(`receipt ${file} is not valid JSON: ${error.message}`);
  }
  if (doc == null || typeof doc !== "object" || Array.isArray(doc)) {
    throw new Error(`receipt ${file} must be a JSON object`);
  }
  if (doc.version !== 2) {
    throw new Error(
      `receipt ${file} declares version ${JSON.stringify(doc.version)}; this build only reads version 2`,
    );
  }
  if (doc.tool !== "hook-units") {
    throw new Error(
      `receipt ${file} declares tool ${JSON.stringify(doc.tool)}; this build only reads the tool "hook-units"`,
    );
  }
  if (doc.ids == null || typeof doc.ids !== "object" || Array.isArray(doc.ids)) {
    throw new Error(`receipt ${file}: "ids" must be a JSON object`);
  }
  return doc;
}

export function saveReceipt(carrierPath, receipt) {
  if (receipt == null || receipt.version !== 2) {
    throw new Error(`refusing to save a receipt for ${carrierPath} whose version is not 2`);
  }
  if (receipt.tool !== "hook-units") {
    throw new Error(`refusing to save a receipt for ${carrierPath} whose tool is not "hook-units"`);
  }
  if (receipt.ids == null || typeof receipt.ids !== "object" || Array.isArray(receipt.ids)) {
    throw new Error(`refusing to save a receipt for ${carrierPath} whose ids are not an object`);
  }
  atomicWriteFile(receiptFileFor(carrierPath), `${JSON.stringify(receipt, null, 2)}\n`);
}
