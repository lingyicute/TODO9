// Snapshot frames carry the low byte of FNV-1a 32 over the wire payload.
// Empty payload hashes to 0xc5, not the old invented 197/147 table.
export function fnv1a8 (buffer) {
  let hash = 0x811c9dc5
  for (const byte of buffer) {
    hash = Math.imul(hash ^ byte, 0x01000193) >>> 0
  }
  return hash & 0xff
}
