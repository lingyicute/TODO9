import { PacketIds } from '../../PacketIds.js'

export class PlayerLeftPacket {
  static id = PacketIds.PlayerLeft

  static encode (writer, packet) {
    writer.writeUInt8(packet.playerId)
    writer.writeUInt8(packet.reason ?? 0)
  }
}
