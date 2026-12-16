import { PacketIds } from '../../PacketIds.js'

// Empty payload. The client sends JoinGame only after it receives this.
export class ConnectPacket {
  static id = PacketIds.Connect
  static encode () {}
}
