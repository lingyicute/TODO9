import { PacketIds } from '../../PacketIds.js'

// [requestId u16][serverTime f64][offset f64]
// serverTime is Unix seconds and becomes the client's clock base; the client adds offset to it.
export class NetTimePongPacket {
  static id = PacketIds.NetTimePong

  static encode (writer, packet) {
    writer.writeUInt16(packet.requestId ?? 0)
    writer.writeDouble(packet.serverTime ?? 0)
    writer.writeDouble(packet.offset ?? 0)
  }
}
