/**
 * Deterministic JSON serialization with sorted object keys, used to compute
 * per-line checksums that stay stable regardless of insertion order.
 *
 * @param {mixed} value Value to serialize.
 * @returns {string} Stable JSON text.
 */
export function stableStringify(value) {
  return JSON.stringify(sortDeep(value))
}

function sortDeep(value) {
  if (Array.isArray(value)) {
    return value.map(item => sortDeep(item))
  }
  if (value !== null && typeof value === 'object') {
    const sorted = {}
    for (const key of Object.keys(value).sort()) {
      sorted[key] = sortDeep(value[key])
    }
    return sorted
  }
  return value
}

/**
 * FNV-1a 32-bit hash rendered as an 8 character lowercase hex string.
 * Good enough to catch a corrupted/torn archive line; the primary torn-write
 * defense is line-by-line JSON parsing that discards only the bad tail line.
 *
 * @param {string} input Text to hash.
 * @returns {string} Hex checksum.
 */
export function fnv1a32Hex(input) {
  let hash = 0x811c9dc5
  const text = String(input)
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return ('0000000' + (hash >>> 0).toString(16)).slice(-8)
}
