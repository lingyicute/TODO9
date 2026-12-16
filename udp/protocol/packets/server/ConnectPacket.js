import { PacketIds } from '../../PacketIds.js'

// Pending id 0: empty payload. The client only sends JoinGame after it receives this.
export class ConnectPacket {
  static id = PacketIds.Connect
  static name = 'ConnectPacket'
  static decode () { return {} }
  static encode () {}
}
