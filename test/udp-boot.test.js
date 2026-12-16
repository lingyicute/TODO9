import test from 'node:test'
import assert from 'node:assert/strict'
import { Client } from 'sky-enet'
import { startRoom } from '../udp/room.js'
import { BinaryWriter } from '../udp/protocol/binary/BinaryWriter.js'
import { BinaryReader } from '../udp/protocol/binary/BinaryReader.js'
import { JoinGamePacket, GameMsgPacket, GameMsgType } from '../udp/protocol/packets/index.js'
import { PacketIds } from '../udp/protocol/PacketIds.js'
import { rawFrame, SnapshotWriter } from '../udp/protocol/snapshot/SnapshotWriter.js'
import { SnapshotReader } from '../udp/protocol/snapshot/SnapshotReader.js'
import { encodeNetLevelDataMsg, decodeNetLevelDataMsg } from '../udp/protocol/types/NetLevelDataMsg.js'
import { fnv1a8 } from '../udp/protocol/snapshot/fnv1a.js'

const PORT = 19998
const TOKEN = Buffer.alloc(32, 0x5a)
const frames = data => {
  const out = []
  for (let offset = 0; offset + 3 <= data.length; offset += 3 + data.readUInt16LE(offset + 1)) {
    out.push({ id: data[offset], body: data.subarray(offset + 3, offset + 3 + data.readUInt16LE(offset + 1)) })
  }
  return out
}
const until = async (fn, ms = 3000) => {
  for (const start = Date.now(); Date.now() - start < ms;) {
    if (fn()) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.fail('timeout')
}
const roster = body => {
  const players = []
  let offset = 1
  for (let i = 0; i < body[0]; i += 1) {
    const id = body[offset]
    const uuid = body.subarray(offset + 1, offset + 17)
    const uuid2 = body.subarray(offset + 17, offset + 33)
    const levelId = body.readUInt32LE(offset + 33)
    players.push({ id, uuid, uuid2, levelId })
    offset += 37
  }
  return players
}
const suffix = (uuid, text) => uuid.toString('hex').endsWith(text)

async function connect (port = PORT) {
  const client = new Client({ ip: '127.0.0.1', port, channelLimit: 1, checksum: true })
  const got = []
  client.on('receive', event => got.push(...frames(event.data)))
  await client.connect({ timeoutMs: 3000 })
  await until(() => got.some(frame => frame.id === PacketIds.Connect))
  return { client, got }
}
function join (peer, uuid, token = TOKEN) {
  const writer = new BinaryWriter()
  writer.writeUInt32(0xabcd)
  writer.writeUInt8(PacketIds.JoinGame)
  writer.writeUInt8(0)
  JoinGamePacket.encode(writer, { uuid, sessionUuid: uuid, sessionToken: token, levelId: 1 })
  peer.client.send(0, writer.toBuffer(), true)
}
function gameMsg (peer, type, key, payload) {
  const writer = new BinaryWriter()
  writer.writeUInt32(0xabcd)
  writer.writeUInt8(PacketIds.GameMsg)
  writer.writeUInt8(0)
  GameMsgPacket.encode(writer, { type, key, payload })
  peer.client.send(0, writer.toBuffer(), true)
}
const gameMsgs = (peer, type) => peer.got.filter(frame => frame.id === PacketIds.GameMsg && frame.body[0] === type)

test('snapshot frames use FNV-1a low byte and raw keyframes', () => {
  assert.equal(fnv1a8(Buffer.alloc(0)), 0xc5)
  const writer = new SnapshotWriter()
  const frame = writer.write(Buffer.from('hello'))
  assert.equal(frame[1], 0)
  assert.notEqual(frame[0], 0)
  assert.equal(frame[2], fnv1a8(Buffer.from('hello')))
  const reader = new SnapshotReader()
  const result = reader.read(frame)
  assert.equal(result.ok, true)
  assert.equal(result.data.toString(), 'hello')
  const corrupt = Buffer.from([1, 0, fnv1a8(Buffer.from('x')) ^ 1, 0x78])
  assert.equal(reader.read(corrupt).reason, 'checksum')
})

test('GameMsg envelope is [type][key][0][payload]', () => {
  const writer = new BinaryWriter()
  GameMsgPacket.encode(writer, { type: 3, key: 0x42, payload: Buffer.from([1, 2]) })
  assert.deepEqual([...writer.toBuffer()], [3, 0x42, 0, 1, 2])
  const decoded = GameMsgPacket.decode(new BinaryReader(Buffer.from([3, 0x42, 0, 1, 2])))
  assert.equal(decoded.key, 0x42)
  assert.deepEqual([...decoded.payload], [1, 2])
})

test('UDP room: connect handshake, roster, election and opaque state relay', async t => {
  const peers = []
  const room = await startRoom({ host: '127.0.0.1', port: PORT, allow: (id, tok) => (id.endsWith('0a') || id.endsWith('0b')) && tok.equals(TOKEN) })
  t.after(async () => {
    for (const peer of peers) { try { peer.client.disconnectNow(); peer.client.stop(); peer.client.destroy() } catch {} }
    await room.stop()
  })
  const a = await connect(); peers.push(a)
  join(a, '00000000-0000-4000-8000-00000000000a')
  await until(() => a.got.some(frame => frame.id === PacketIds.EnterGame))
  const aRoster = roster(a.got.find(frame => frame.id === PacketIds.EnterGame).body)
  assert.equal(aRoster.length, 1)
  const aId = aRoster[0].id

  // Learn a's envelope key; the queued election keyframe must then arrive.
  gameMsg(a, GameMsgType.DeltaAck, 0x11, Buffer.from([0, 0]))
  await until(() => gameMsgs(a, GameMsgType.LevelDataElect).length)
  const elect = gameMsgs(a, GameMsgType.LevelDataElect)[0].body
  assert.equal(elect[1], 0x11)
  const electFrame = elect.subarray(3)
  const electData = new SnapshotReader().read(electFrame).data
  assert.equal(electData[0], aId) // the first player is the elected authority

  const b = await connect(); peers.push(b)
  join(b, '00000000-0000-4000-8000-00000000000b')
  await until(() => b.got.some(frame => frame.id === PacketIds.EnterGame))
  await until(() => a.got.filter(frame => frame.id === PacketIds.EnterGame).length >= 2)
  const bRoster = roster(b.got.find(frame => frame.id === PacketIds.EnterGame).body)
  assert.equal(bRoster.length, 2)
  assert.ok(bRoster.some(player => suffix(player.uuid, '0b')))
  assert.ok(roster(a.got.filter(frame => frame.id === PacketIds.EnterGame).at(-1).body).length === 2)

  gameMsg(b, GameMsgType.DeltaAck, 0x22, Buffer.from([0, 0]))
  await until(() => gameMsgs(b, GameMsgType.LevelDataElect).length)

  const state = Buffer.from([9, 8, 7, 6])
  const record = Buffer.alloc(5 + state.length)
  record[0] = aId
  record.writeUInt32LE(state.length, 1)
  state.copy(record, 5)
  gameMsg(a, GameMsgType.PlayerStateDelta, 0x11, rawFrame(record, 1))
  await until(() => gameMsgs(b, GameMsgType.PlayerStateDelta).length)
  const relayed = gameMsgs(b, GameMsgType.PlayerStateDelta)[0].body
  assert.equal(relayed[1], 0x22) // recipient's key, not the sender's
  assert.equal(relayed[2], 0)
  const relayedFrame = relayed.subarray(3)
  assert.equal(relayedFrame[1], 0) // full raw keyframe
  const relayedState = new SnapshotReader().read(relayedFrame).data
  assert.equal(relayedState[0], aId)
  assert.deepEqual([...relayedState.subarray(5, 5 + state.length)], [...state])

  // The server acknowledges the frame it just consumed (player seq only).
  await until(() => gameMsgs(a, GameMsgType.DeltaAck).length)
  assert.deepEqual([...gameMsgs(a, GameMsgType.DeltaAck)[0].body.subarray(3)], [1, 0])

  // NetRpc bytes are opaque but the envelope key belongs to the recipient.
  const rpc = Buffer.from([0xde, 0xad, 0xbe, 0xef])
  gameMsg(a, GameMsgType.NetRpc, 0x11, rpc)
  await until(() => gameMsgs(b, GameMsgType.NetRpc).length)
  const relayedRpc = gameMsgs(b, GameMsgType.NetRpc)[0].body
  assert.equal(relayedRpc[1], 0x22)
  assert.deepEqual([...relayedRpc.subarray(3)], [...rpc])

  // Authority level data is re-framed as a raw keyframe and keeps its bytes.
  const authorityVersion = electData.readUInt16LE(5)
  const levelBytes = encodeNetLevelDataMsg({
    electedPlayer: aId,
    levelId: 1,
    authorityVersion,
    hasInitialData: true,
    levelHash: 0x12345678,
    mergeState: 0,
    levelData: Buffer.from('level-data')
  })
  gameMsg(a, GameMsgType.LevelDataUpdate, 0x11, rawFrame(levelBytes, 2))
  await until(() => gameMsgs(b, GameMsgType.LevelDataUpdate).length)
  const relayedLevel = gameMsgs(b, GameMsgType.LevelDataUpdate)[0].body
  assert.equal(relayedLevel[1], 0x22)
  const relayedLevelFrame = relayedLevel.subarray(3)
  assert.equal(relayedLevelFrame[1], 0)
  const levelMessage = decodeNetLevelDataMsg(new SnapshotReader().read(relayedLevelFrame).data)
  assert.equal(levelMessage.levelId, 1)
  assert.equal(levelMessage.levelData.toString(), 'level-data')

  // Unknown account and a known id with the wrong token are both dropped.
  const x = await connect(); peers.push(x); join(x, '00000000-0000-4000-8000-0000000000ff')
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.ok(!x.got.some(frame => frame.id === PacketIds.EnterGame))
  const y = await connect(); peers.push(y); join(y, '00000000-0000-4000-8000-00000000000a', Buffer.alloc(32, 1))
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.ok(!y.got.some(frame => frame.id === PacketIds.EnterGame))
  assert.ok(!a.got.some(frame => frame.id === PacketIds.PlayerLeft))

  room.kick('00000000-0000-4000-8000-00000000000b')
  await until(() => a.got.some(frame => frame.id === PacketIds.PlayerLeft))
})

test('UDP room: accepts eight players and refuses the ninth', async t => {
  const EIGHT_PORT = 19997
  const peers = []
  const room = await startRoom({ host: '127.0.0.1', port: EIGHT_PORT, allow: () => true })
  t.after(async () => {
    for (const peer of peers) { try { peer.client.disconnectNow(); peer.client.stop(); peer.client.destroy() } catch {} }
    await room.stop()
  })
  const uuidFor = n => `00000000-0000-4000-8000-0000000000${n.toString(16).padStart(2, '0')}`
  const first = await connect(EIGHT_PORT); peers.push(first)
  for (let count = 1; count <= 8; count += 1) {
    const peer = count === 1 ? first : await connect(EIGHT_PORT)
    if (count !== 1) peers.push(peer)
    join(peer, uuidFor(count))
    await until(() => {
      const enter = peer.got.filter(frame => frame.id === PacketIds.EnterGame).at(-1)
      return enter && roster(enter.body).length === count
    })
    if (count > 1) {
      await until(() => {
        const enter = first.got.filter(frame => frame.id === PacketIds.EnterGame).at(-1)
        return enter && roster(enter.body).length === count
      })
    }
  }
  assert.equal(roster(first.got.filter(frame => frame.id === PacketIds.EnterGame).at(-1).body).length, 8)

  const ninth = await connect(EIGHT_PORT); peers.push(ninth)
  join(ninth, uuidFor(9))
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.ok(!ninth.got.some(frame => frame.id === PacketIds.EnterGame))
  assert.equal(roster(first.got.filter(frame => frame.id === PacketIds.EnterGame).at(-1).body).length, 8)
})

test('UDP room: a Disconnect message removes the player at once', async t => {
  const DISCONNECT_PORT = 19996
  const peers = []
  const room = await startRoom({ host: '127.0.0.1', port: DISCONNECT_PORT, allow: () => true })
  t.after(async () => {
    for (const peer of peers) { try { peer.client.disconnectNow(); peer.client.stop(); peer.client.destroy() } catch {} }
    await room.stop()
  })
  const a = await connect(DISCONNECT_PORT); peers.push(a)
  const b = await connect(DISCONNECT_PORT); peers.push(b)
  join(a, '00000000-0000-4000-8000-00000000000a')
  await until(() => a.got.some(frame => frame.id === PacketIds.EnterGame))
  join(b, '00000000-0000-4000-8000-00000000000b')
  await until(() => b.got.some(frame => frame.id === PacketIds.EnterGame))
  await until(() => a.got.filter(frame => frame.id === PacketIds.EnterGame).length >= 2) // a has seen b arrive
  const writer = new BinaryWriter()
  writer.writeUInt32(0xabcd)
  writer.writeUInt8(PacketIds.Disconnect)
  writer.writeUInt8(0)
  b.client.send(0, writer.toBuffer(), true)
  await until(() => a.got.some(frame => frame.id === PacketIds.PlayerLeft))
})
