// Small dependency-free helpers shared across lib/ modules.

export function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
