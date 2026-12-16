import { fnv1a8 } from './fnv1a.js'
import { SNAPSHOT_MAX_DATA_BYTES } from './constants.js'

// Frame layout (client code at 0x2ab12e0 / 0x2ab1c18 / 0x2ab1d8c):
//   [seq u8][base u8][checksum u8][payload]
// base == 0: the payload is the full state. Otherwise it is RLE-compressed and
// XORed against the stored frame whose seq equals base. Frames with seq != 0 go
// into a 16-entry window; seq == 0 frames are applied but not stored, and
// seq == base == 0 is invalid. RLE: 0x00 N stands for N zero bytes (N >= 1).
const MAX_WINDOW = 16

export class SnapshotReader {
  constructor ({ maxDataLength = SNAPSHOT_MAX_DATA_BYTES } = {}) {
    this.maxDataLength = maxDataLength
    this.window = new Map()
    this.order = []
  }

  read (input) {
    if (input.length < 3) return { ok: false, reason: 'short_frame' }
    const seq = input[0], base = input[1], checksum = input[2], payload = input.subarray(3)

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
    return { ok: true, data, seq }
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
