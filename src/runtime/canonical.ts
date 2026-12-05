/**
 * Canonical tool arguments.
 *
 * Models often re-send the same call with a different key order or harmless
 * whitespace. Comparing raw JSON strings therefore mistakes the same call for a
 * new one (or the reverse); the repeat guard needs a stable signature.
 *
 * Only property order is normalised. Array order is preserved because it is
 * semantic (`["a","b"]` is not `["b","a"]`), and malformed JSON falls back to
 * the raw text so the caller still gets a deterministic key.
 */
export function canonicalArguments(raw: string): string {
  try {
    return JSON.stringify(sortValue(JSON.parse(raw) as unknown))
  } catch {
    return raw
  }
}

/** Stable tool-call signature: the name plus canonical arguments. */
export function toolSignature(name: string, rawArguments: string): string {
  return `${name}\u0000${canonicalArguments(rawArguments)}`
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue)
  if (value === null || typeof value !== 'object') return value
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, child]) => [key, sortValue(child)] as const)
  // `Object.fromEntries` creates own data properties, so a `__proto__` key
  // cannot mutate the result's prototype.
  return Object.fromEntries(entries)
}
