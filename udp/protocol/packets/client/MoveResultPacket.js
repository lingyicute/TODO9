import { PacketIds } from '../../PacketIds.js'

// C->S id 10 is exactly one byte (0 after EnterGame, 2 on a split move).
export class MoveResultPacket {
  static id = PacketIds.MoveResult
  static name = 'MoveResultPacket'
  static decode (reader) { return { result: reader.readUInt8() } }
  static encode (writer, packet) { writer.writeUInt8(packet?.result ?? 0) }
}
