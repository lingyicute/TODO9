// LSB-first bit stream with byte-aligned raw primitives, matching the client's
// serialization helpers (0x29e8034 / 0x29e94c4 / 0x29e9690).
export class BinaryWriter {
  constructor(initialSize = 256) {
    this.buffer = Buffer.allocUnsafe(initialSize);
    this.offset = 0;
    this.bitOffset = 0;
  }

  alignToByte() {
    if (this.bitOffset !== 0) {
      this.offset += 1;
      this.bitOffset = 0;
    }
  }

  ensure(size) {
    const required = this.offset + size;
    if (required <= this.buffer.length) return;
    let nextSize = this.buffer.length;
    while (nextSize < required) nextSize *= 2;
    const next = Buffer.allocUnsafe(nextSize);
    this.buffer.copy(next, 0, 0, this.offset + (this.bitOffset ? 1 : 0));
    this.buffer = next;
  }

  writeUInt8(value) {
    this.alignToByte();
    this.ensure(1);
    this.buffer.writeUInt8(value & 0xff, this.offset++);
  }

  writeUInt16(value) {
    this.alignToByte();
    this.ensure(2);
    this.buffer.writeUInt16LE(value & 0xffff, this.offset);
    this.offset += 2;
  }

  writeUInt32(value) {
    this.alignToByte();
    this.ensure(4);
    this.buffer.writeUInt32LE(value >>> 0, this.offset);
    this.offset += 4;
  }

  writeUInt64(value) {
    this.alignToByte();
    this.ensure(8);
    this.buffer.writeBigUInt64LE(BigInt(value), this.offset);
    this.offset += 8;
  }

  writeDouble(value) {
    this.alignToByte();
    this.ensure(8);
    this.buffer.writeDoubleLE(Number(value), this.offset);
    this.offset += 8;
  }

  writeBytes(value) {
    this.alignToByte();
    const buffer = Buffer.from(value);
    this.ensure(buffer.length);
    buffer.copy(this.buffer, this.offset);
    this.offset += buffer.length;
  }

  writeBits(value, count) {
    if (!Number.isInteger(count) || count < 0 || count > 32) {
      throw new RangeError(`invalid bit count: ${count}`);
    }
    const numeric = Number(value);
    if (!Number.isSafeInteger(numeric) || numeric < 0 || (count < 32 && numeric >= 2 ** count)) {
      throw new RangeError(`value ${value} does not fit in ${count} bits`);
    }
    if (count === 0) return;
    this.ensure(Math.ceil((this.bitOffset + count) / 8));
    for (let index = 0; index < count; index += 1) {
      if (this.bitOffset === 0) this.buffer[this.offset] = 0;
      if (Math.floor(numeric / (2 ** index)) % 2 === 1) {
        this.buffer[this.offset] |= 1 << this.bitOffset;
      }
      this.bitOffset += 1;
      if (this.bitOffset === 8) {
        this.bitOffset = 0;
        this.offset += 1;
      }
    }
  }

  writeBool(value) {
    this.writeBits(value ? 1 : 0, 1);
  }

  writeCompressed(value, max = 0xff) {
    if (!Number.isInteger(max) || max < 0 || max > 0xffffffff) {
      throw new RangeError(`invalid compressed maximum: ${max}`);
    }
    const bits = max === 0 ? 0 : Math.ceil(Math.log2(max + 1));
    if (!Number.isInteger(value) || value < 0 || value > max) {
      throw new RangeError(`compressed value ${value} exceeds ${max}`);
    }
    this.writeBits(value, bits);
  }

  toBuffer() {
    this.alignToByte();
    return Buffer.from(this.buffer.subarray(0, this.offset));
  }
}
