import { PacketIds } from '../../PacketIds.js'
import { ProtocolError } from '../../../errors.js'
import { TgcUuid } from '../../types/TgcUuid.js'

const MAX_ENTER_GAME_PLAYERS = 8

// Roster codec 0x1acd638: u8 count, then per record [u8 netId][16B uuid1][16B uuid2][u32 levelId].
// There is no compressed count and no padding on the wire. The client's
// NetPlayerBarn add path 0x1adb9dc stops at 8 players (cmp w8, #8).
export class EnterGamePacket {
  static id = PacketIds.EnterGame
  static name = 'EnterGamePacket'

  static encode (writer, packet) {
    const players = packet.players ?? []
    if (players.length > MAX_ENTER_GAME_PLAYERS) {
      throw new ProtocolError('EnterGame player list too large', { count: players.length, max: MAX_ENTER_GAME_PLAYERS })
    }
    writer.writeUInt8(players.length)
    for (const player of players) {
      writer.writeUInt8(player.netId ?? player.id ?? 0)
      const uuid = player.uuid instanceof TgcUuid ? player.uuid : new TgcUuid(player.uuid ?? Buffer.alloc(16))
      const uuid2 = player.uuid2 instanceof TgcUuid ? player.uuid2 : new TgcUuid(player.uuid2 ?? Buffer.alloc(16))
      uuid.encode(writer)
      uuid2.encode(writer)
      writer.writeUInt32(player.levelId ?? 0)
    }
  }
}
