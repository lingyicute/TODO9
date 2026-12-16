import { PacketIds } from '../../PacketIds.js'
import { NetVersion } from '../../types/NetVersion.js'

export class LevelUpdatePacket {
  static id = PacketIds.LevelUpdate

  static decode (reader) {
    return {
      levelChangeCount: reader.readUInt8(),
      netVersion: NetVersion.decode(reader),
      levelStatus: reader.readUInt8(),
      levelId: reader.readUInt32(),
      levelSummary: reader.readBytes(64),
      trailingState: reader.readBool()
    }
  }
}
