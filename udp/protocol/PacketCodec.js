import { BinaryReader } from './binary/BinaryReader.js'
import { BinaryWriter } from './binary/BinaryWriter.js'
import * as packets from './packets/index.js'
import { ProtocolError } from '../errors.js'

// Only packets this server reads or writes; anything else the client sends is ignored.
const packetTypes = new Map(Object.values(packets).filter(p => p.id !== undefined).map(p => [p.id, p]))

export class PacketCodec {
  decodeClient (buffer) {
    const reader = new BinaryReader(buffer)
    const token = reader.readUInt32()
    const id = reader.readUInt8()
    const sequence = reader.readUInt8()
    const packetType = packetTypes.get(id)

    if (!packetType?.decode) {
      const raw = reader.remaining > 0 ? reader.readBytes(reader.remaining) : Buffer.alloc(0)
      return {
        id,
        token,
        sequence,
        payload: { raw },
        unknown: true
      }
    }

    const payload = packetType.decode(reader)
    return {
      id,
      token,
      sequence,
      payload
    }
  }

  encodeServer (packet) {
    const packetType = packetTypes.get(packet.id)
    if (!packetType?.encode) {
      throw new ProtocolError('unknown server packet', { id: packet.id })
    }

    const payloadWriter = new BinaryWriter()
    packetType.encode(payloadWriter, packet.payload ?? {})

    const payload = payloadWriter.toBuffer()
    if (payload.length > 0x2100) {
      throw new ProtocolError('server packet payload too large', {
        id: packet.id,
        length: payload.length,
        max: 0x2100
      })
    }

    // Server-to-client frame: [id u8][payload length u16 LE][payload]
    const writer = new BinaryWriter(3 + payload.length)
    writer.writeUInt8(packet.id)
    writer.writeUInt16(payload.length)
    writer.writeBytes(payload)
    return writer.toBuffer()
  }
}
