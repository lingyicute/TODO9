import { PacketIds } from '../../PacketIds.js'

export class NetTimePingPacket {
  static id = PacketIds.NetTimePing

  static decode (reader) {
    return { requestId: reader.readUInt16() }
  }
}
