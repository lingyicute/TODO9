import { fnv1a8 } from './fnv1a.js'
import { SNAPSHOT_MAX_DATA_BYTES } from './constants.js'

// Every frame the server sends is a self-contained keyframe (base 0, non-zero
// sequence), so a recipient never needs a base frame or any RLE/XOR state.
export class SnapshotWriter {
  constructor ({ maxDataLength = SNAPSHOT_MAX_DATA_BYTES } = {}) {
    this.maxDataLength = maxDataLength
    this.sequence = 0
  }

  nextSequence () {
    this.sequence = (this.sequence + 1) & 0xff
    if (this.sequence === 0) this.sequence = 1
    return this.sequence
  }

  write (data) {
    const body = Buffer.isBuffer(data) ? data : Buffer.from(data)
    if (body.length > this.maxDataLength) return null
    return rawFrame(body, this.nextSequence())
  }
}

export function rawFrame (data, seq = 1) {
  const body = Buffer.isBuffer(data) ? data : Buffer.from(data)
  const frame = Buffer.allocUnsafe(3 + body.length)
  frame[0] = seq & 0xff || 1
  frame[1] = 0
  frame[2] = fnv1a8(body)
  body.copy(frame, 3)
  return frame
}
