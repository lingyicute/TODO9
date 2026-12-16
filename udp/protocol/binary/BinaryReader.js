import { ProtocolError } from '../../errors.js';

// LSB-first bit stream with byte-aligned raw primitives, matching the client's
// serialization helpers (0x29e8034 / 0x29e94c4 / 0x29e76bc).
export class BinaryReader {
  constructor(buffer) {
    this.buffer = Buffer.from(buffer);
    this.offset = 0;
    this.bitOffset = 0;
  }

  get remaining() {
    return this.buffer.length - this.offset - (this.bitOffset ? 1 : 0);
  }

  get remainingBits() {
    return (this.buffer.length - this.offset) * 8 - this.bitOffset;
  }

  alignToByte() {
    if (this.bitOffset !== 0) {
      this.bitOffset = 0;
      this.offset += 1;
    }
  }

  ensure(size) {
    this.alignToByte();
    if (this.remaining < size) {
      throw new ProtocolError('packet buffer underflow', {
        offset: this.offset,
        need: size,
        remaining: this.remaining
      });
    }
  }

  skip(size) {
    this.alignToByte();
    this.ensure(size);
    this.offset += size;
  }

  readUInt8() {
    this.ensure(1);
    return this.buffer.readUInt8(this.offset++);
  }

  readUInt16() {
    this.ensure(2);
    const value = this.buffer.readUInt16LE(this.offset);
    this.offset += 2;
    return value;
  }

  readUInt32() {
    this.ensure(4);
    const value = this.buffer.readUInt32LE(this.offset);
    this.offset += 4;
    return value;
  }

  readUInt64() {
    this.ensure(8);
    const value = this.buffer.readBigUInt64LE(this.offset);
    this.offset += 8;
    return value;
  }

  readDouble() {
    this.ensure(8);
    const value = this.buffer.readDoubleLE(this.offset);
    this.offset += 8;
    return value;
  }

  readBytes(size) {
    this.alignToByte();
    this.ensure(size);
    const value = this.buffer.subarray(this.offset, this.offset + size);
    this.offset += size;
    return value;
  }

  readBits(count) {
    if (!Number.isInteger(count) || count < 0 || count > 32) {
      throw new ProtocolError('invalid bit count', { count });
    }
    if (this.remainingBits < count) {
      throw new ProtocolError('packet buffer underflow', {
        offset: this.offset,
        bitOffset: this.bitOffset,
        needBits: count,
        remainingBits: this.remainingBits
      });
    }
    let value = 0;
    for (let index = 0; index < count; index += 1) {
      const bit = (this.buffer[this.offset] >>> this.bitOffset) & 1;
      value += bit * (2 ** index);
      this.bitOffset += 1;
      if (this.bitOffset === 8) {
        this.bitOffset = 0;
        this.offset += 1;
      }
    }
    return value >>> 0;
  }

  readBool() {
    return this.readBits(1) !== 0;
  }

  readCompressed(max = 0xff) {
    if (!Number.isInteger(max) || max < 0 || max > 0xffffffff) {
      throw new ProtocolError('invalid compressed maximum', { max });
    }
    const bits = max === 0 ? 0 : Math.ceil(Math.log2(max + 1));
    const value = bits === 0 ? 0 : this.readBits(bits);
    if (value > max) {
      throw new ProtocolError('compressed value exceeds maximum', { value, max });
    }
    return value;
  }
}
