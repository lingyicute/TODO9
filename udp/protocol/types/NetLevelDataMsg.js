import { BinaryReader } from '../binary/BinaryReader.js'
import { BinaryWriter } from '../binary/BinaryWriter.js'
import { NET_LEVEL_DATA_MAX_BYTES } from '../snapshot/constants.js'
import { ProtocolError } from '../../errors.js'

// Decoded NetLevelData message (not its snapshot frame), as serialized at 0x1accdf8:
//   [electedPlayer u8][levelId u32][authorityVersion u16][hasInitialData bit, padded to a byte]
//   [u16][u8][levelHash u32][mergeState u8][u16][u16][dataLength u16][data]
// The fixed header is 22 bytes; an empty election message is exactly that long.
// The unnamed fields are carried through unchanged; their meaning is not known.
const NET_LEVEL_DATA_HEADER_BYTES = 22

function unsignedField (name, value, max) {
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw new ProtocolError(`invalid NetLevelData ${name}`, { value, max })
  }
}

export function decodeNetLevelDataMsg (buffer) {
  const reader = buffer instanceof BinaryReader ? buffer : new BinaryReader(buffer)
  const electedPlayer = reader.readUInt8()
  const levelId = reader.readUInt32()
  const authorityVersion = reader.readUInt16()
  const hasInitialData = reader.readBool()
  reader.alignToByte()
  const unknown2 = reader.readUInt16()
  const unknown3 = reader.readUInt8()
  const levelHash = reader.readUInt32()
  const mergeState = reader.readUInt8()
  const unknown5 = reader.readUInt16()
  const unknown6 = reader.readUInt16()
  const dataLength = reader.readUInt16()
  if (dataLength > NET_LEVEL_DATA_MAX_BYTES) {
    throw new ProtocolError('level data too large', { dataLength, max: NET_LEVEL_DATA_MAX_BYTES })
  }
  const levelData = reader.readBytes(dataLength)
  if (reader.remaining !== 0) {
    throw new ProtocolError('NetLevelData has trailing bytes', { trailingBytes: reader.remaining })
  }
  return {
    electedPlayer, levelId, authorityVersion, hasInitialData,
    unknown2, unknown3, levelHash, mergeState, unknown5, unknown6, dataLength, levelData
  }
}

export function encodeNetLevelDataMsg (packet) {
  const {
    electedPlayer = 0, levelId, authorityVersion = 0, hasInitialData = false,
    unknown2 = 0, unknown3 = 0, levelHash = 0, mergeState = 0, unknown5 = 0, unknown6 = 0,
    levelData = Buffer.alloc(0)
  } = packet
  if (!Buffer.isBuffer(levelData) && !(levelData instanceof Uint8Array)) {
    throw new ProtocolError('NetLevelData body must be bytes')
  }
  if (typeof hasInitialData !== 'boolean') throw new ProtocolError('invalid NetLevelData hasInitialData')
  for (const [name, value, max] of [
    ['electedPlayer', electedPlayer, 0xff], ['levelId', levelId, 0xffffffff],
    ['authorityVersion', authorityVersion, 0xffff],
    ['unknown2', unknown2, 0xffff], ['unknown3', unknown3, 0xff],
    ['levelHash', levelHash, 0xffffffff], ['mergeState', mergeState, 0xff],
    ['unknown5', unknown5, 0xffff], ['unknown6', unknown6, 0xffff]
  ]) unsignedField(name, value, max)
  if (levelData.length > NET_LEVEL_DATA_MAX_BYTES) {
    throw new ProtocolError('level data too large', { dataLength: levelData.length, max: NET_LEVEL_DATA_MAX_BYTES })
  }

  const writer = new BinaryWriter(NET_LEVEL_DATA_HEADER_BYTES + levelData.length)
  writer.writeUInt8(electedPlayer)
  writer.writeUInt32(levelId)
  writer.writeUInt16(authorityVersion)
  writer.writeBool(hasInitialData)
  writer.writeUInt16(unknown2)
  writer.writeUInt8(unknown3)
  writer.writeUInt32(levelHash)
  writer.writeUInt8(mergeState)
  writer.writeUInt16(unknown5)
  writer.writeUInt16(unknown6)
  writer.writeUInt16(levelData.length)
  writer.writeBytes(levelData)
  return writer.toBuffer()
}
