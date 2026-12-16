import { fnv1a8 } from './fnv1a.js'
import { SNAPSHOT_MAX_DATA_BYTES } from './constants.js'

// Verified from 0x2ab12e0 / 0x2ab1c18 / 0x2ab1d8c:
//   [seq u8][base u8][fnv1a32-low u8][payload]
// base == 0: payload is the raw state. Otherwise payload is RLE+XOR against
// the stored frame named by base. seq != 0 frames are stored in a 16-entry
// window; seq == 0 frames are applied but not stored, and seq==base==0 is
// rejected. RLE: 0x00 N means N zero bytes (N >= 1).
const MAX_WINDOW = 16

export class SnapshotReader {
  constructor ({ maxDataLength = SNAPSHOT_MAX_DATA_BYTES } = {}) {
    this.maxDataLength = maxDataLength
    this.window = new Map()
    this.order = []
  }

  read (input) {
    let seq, base, checksum, payload
    if (Buffer.isBuffer(input)) {
      if (input.length < 3) return { ok: false, reason: 'short_frame' }
      seq = input[0]; base = input[1]; checksum = input[2]; payload = input.subarray(3)
    } else {
      seq = input.sequence ?? 0
      base = input.base ?? 0
      checksum = input.checksum
      payload = Buffer.isBuffer(input.payload) ? input.payload : Buffer.from(input.payload ?? [])
      if (checksum === undefined) checksum = fnv1a8(payload)
    }

    if (seq === 0 && base === 0) return { ok: false, reason: 'invalid_frame' }
    if (fnv1a8(payload) !== checksum) return { ok: false, reason: 'checksum' }

    let data
    if (base === 0) {
      data = Buffer.from(payload)
    } else {
      const baseData = this.window.get(base)
      if (!baseData) return { ok: false, reason: 'missing_base' }
      const diff = rleDecode(payload, this.maxDataLength)
      if (!diff) return { ok: false, reason: 'rle' }
      if (diff.length > this.maxDataLength) return { ok: false, reason: 'oversize' }
      data = Buffer.allocUnsafe(diff.length)
      const shared = Math.min(baseData.length, diff.length)
      for (let i = 0; i < shared; i += 1) data[i] = baseData[i] ^ diff[i]
      if (diff.length > shared) diff.copy(data, shared)
    }

    if (data.length > this.maxDataLength) return { ok: false, reason: 'oversize' }
    if (seq !== 0) this.store(seq, data)
    return { ok: true, data, seq, raw: base === 0 }
  }

  store (seq, data) {
    if (this.window.has(seq)) this.order = this.order.filter(value => value !== seq)
    this.window.set(seq, Buffer.from(data))
    this.order.push(seq)
    while (this.order.length > MAX_WINDOW) this.window.delete(this.order.shift())
  }
}

function rleDecode (payload, max) {
  const out = Buffer.allocUnsafe(max)
  let offset = 0
  for (let i = 0; i < payload.length;) {
    const byte = payload[i++]
    if (byte !== 0) {
      if (offset >= max) return null
      out[offset++] = byte
      continue
    }
    if (i >= payload.length) return null
    const count = payload[i++]
    if (count === 0 || offset + count > max) return null
    out.fill(0, offset, offset + count)
    offset += count
  }
  return out.subarray(0, offset)
}
