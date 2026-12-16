import { PacketIds } from '../../protocol/PacketIds.js'
import { GameMsgType } from '../../protocol/packets/shared/GameMsgPacket.js'
import { SnapshotReader } from '../../protocol/snapshot/SnapshotReader.js'
import { rawFrame } from '../../protocol/snapshot/SnapshotWriter.js'
import { decodeNetLevelDataMsg, encodeNetLevelDataMsg } from '../../protocol/types/NetLevelDataMsg.js'
import { PLAYER_STATE_MAX_BYTES } from '../../protocol/snapshot/constants.js'

const PLAYER_STATE_BATCH_LIMIT = 0x20f0
const OUTBOX_LIMIT = 64

// Types the client sends us that are safe to forward untouched: the outer
// envelope is rewritten per recipient, everything inside is opaque bytes.
const RELAY_TYPES = new Set([
  GameMsgType.NetRpc,
  GameMsgType.Critters,
  GameMsgType.MusicSync
])

/**
 * GameMsg relay and snapshot termination.
 *
 * Incoming type 3 / 11 frames are decoded with a reader owned by the sender,
 * cached as opaque bytes, then re-emitted to every other player as a fresh raw
 * keyframe (base 0, new sequence). A recipient therefore never has to share the
 * sender's sequence/window state. Type 8 is the server's election keyframe.
 */
export class GameMessageService {
  constructor ({ players, levels, broadcaster, logger }) {
    this.players = players
    this.levels = levels
    this.broadcaster = broadcaster
    this.logger = logger
    this.levelBytes = new Map() // levelId -> NetLevelData bytes
  }

  handle (session, packet) {
    const source = this.players.getBySession(session)
    if (!source) return
    if (source.gameKey !== packet.key) {
      source.gameKey = packet.key
      const queued = source.outbox.splice(0)
      for (const message of queued) this.send(source, message.type, message.payload)
    }

    switch (packet.type) {
      case GameMsgType.PlayerStateDelta:
        this.receivePlayerState(source, packet.payload)
        return
      case GameMsgType.LevelDataUpdate:
        this.receiveLevelData(source, packet.payload)
        return
      case GameMsgType.LevelDataElect:
        this.receiveElect(source, packet.payload)
        return
      case GameMsgType.DeltaAck:
        return
      default:
        if (RELAY_TYPES.has(packet.type)) this.relay(source, packet.type, packet.payload)
    }
  }

  send (target, type, payload) {
    if (!target?.session) return false
    if (target.gameKey === null) {
      if (target.outbox.length >= OUTBOX_LIMIT) target.outbox.shift()
      target.outbox.push({ type, payload })
      return false
    }
    return this.broadcaster.send(target.session, {
      id: PacketIds.GameMsg,
      payload: { type, key: target.gameKey, payload }
    })
  }

  relay (source, type, payload) {
    for (const target of this.players.listInLevel(source.levelId)) {
      if (target === source) continue
      this.send(target, type, payload)
    }
  }

  // ---- player state (inner type 3) -------------------------------------

  receivePlayerState (source, frame) {
    const result = source.playerReader.read(frame)
    if (!result.ok) return
    if (result.seq) source.lastPlayerSeq = result.seq

    const body = result.data
    let offset = 0
    let changed = false
    while (offset + 5 <= body.length) {
      const playerId = body[offset]
      const length = body.readUInt32LE(offset + 1)
      offset += 5
      if (offset + length > body.length) break
      const state = body.subarray(offset, offset + length)
      offset += length
      // A client is authoritative only for its own state record.
      if (playerId !== source.id || length > PLAYER_STATE_MAX_BYTES) continue
      source.state = Buffer.from(state)
      changed = true
    }
    if (changed) this.pushStateToLevel(source)
  }

  pushStateToLevel (source) {
    if (!source.state) return
    const payload = encodeStateRecords([{ id: source.id, state: source.state }])
    for (const target of this.players.listInLevel(source.levelId)) {
      if (target === source) continue
      this.sendRecord(target, payload)
    }
  }

  sendRecord (target, payload) {
    if (payload.length > PLAYER_STATE_BATCH_LIMIT) return
    const frame = target.playerWriter.write(payload)
    if (frame) this.send(target, GameMsgType.PlayerStateDelta, frame)
  }

  syncStatesTo (target) {
    let records = []
    let size = 0
    const flush = () => {
      if (!records.length) return
      this.sendRecord(target, encodeStateRecords(records))
      records = []
      size = 0
    }
    for (const player of this.players.listInLevel(target.levelId)) {
      if (player === target || !player.state) continue
      const entry = 5 + player.state.length
      // Eight max-size states exceed one state frame; split across several
      // sequential frames on the recipient's type-3 channel.
      if (size + entry > PLAYER_STATE_BATCH_LIMIT) flush()
      records.push({ id: player.id, state: player.state })
      size += entry
    }
    flush()
  }

  // ---- level data (inner types 8 / 11) ---------------------------------

  receiveLevelData (source, frame) {
    const result = source.levelReader.read(frame)
    if (!result.ok) return
    if (result.seq) source.lastLevelSeq = result.seq

    let message
    try {
      message = decodeNetLevelDataMsg(result.data)
    } catch {
      return
    }
    if (message.levelId !== source.levelId) return

    const authority = this.levels.getAuthority(source.levelId)
    if (authority && authority !== source) {
      this.logger?.debug?.({ playerId: source.id, levelId: source.levelId }, 'ignored level data from non-authority')
      return
    }
    const bytes = Buffer.from(result.data)
    bytes[0] = source.id
    bytes.writeUInt16LE(this.levels.getAuthorityVersion(source.levelId), 5)
    this.saveLevelData(source.levelId, bytes)
    if (!authority) {
      this.levels.setAuthority(source.levelId, source, { reason: 'level_data_first' })
      this.pushElect(source.levelId)
    }
    this.broadcastLevelData(source)
  }

  // Type 8 is the server's election. Ignore a client trying to elect itself;
  // only adopt a keyframe if the level has no authority yet.
  receiveElect (source, frame) {
    let result
    try {
      result = new SnapshotReader().read(frame)
    } catch {
      return
    }
    if (!result.ok) return
    try {
      const message = decodeNetLevelDataMsg(result.data)
      if (message.levelId !== source.levelId) return
      const authority = this.levels.getAuthority(source.levelId)
      if (authority && authority !== source) return
      const bytes = Buffer.from(result.data)
      bytes[0] = source.id
      bytes.writeUInt16LE(this.levels.getAuthorityVersion(source.levelId), 5)
      this.saveLevelData(source.levelId, bytes)
      if (!authority) {
        this.levels.setAuthority(source.levelId, source, { reason: 'client_elect' })
        this.pushElect(source.levelId)
      }
    } catch {}
  }

  saveLevelData (levelId, bytes) {
    if (!this.levelBytes.has(levelId) && this.levelBytes.size >= 64) {
      this.levelBytes.delete(this.levelBytes.keys().next().value)
    }
    this.levelBytes.set(levelId, Buffer.from(bytes))
  }

  broadcastLevelData (source) {
    const bytes = this.levelBytes.get(source.levelId)
    if (!bytes) return
    for (const target of this.players.listInLevel(source.levelId)) {
      if (target === source) continue
      const frame = target.levelWriter.write(bytes)
      if (frame) this.send(target, GameMsgType.LevelDataUpdate, frame)
    }
  }

  seedLevel (player, join) {
    const existing = this.levelBytes.get(player.levelId)
    if (existing?.[7] & 1) return
    const data = Buffer.from(join.levelData ?? [])
    if (!data.length) return
    const authority = this.levels.getAuthority(player.levelId) ?? player
    const bytes = encodeNetLevelDataMsg({
      electedPlayer: authority.id,
      levelId: player.levelId,
      authorityVersion: this.levels.getAuthorityVersion(player.levelId),
      hasInitialData: true,
      levelHash: join.netVersion?.levelHash ?? 0,
      mergeState: join.mergeState ?? 0,
      levelData: data
    })
    this.saveLevelData(player.levelId, bytes)
  }

  electBytes (levelId) {
    const authority = this.levels.getAuthority(levelId)
    if (!authority) return null
    const version = this.levels.getAuthorityVersion(levelId)
    const cached = this.levelBytes.get(levelId)
    if (cached) {
      const bytes = Buffer.from(cached)
      bytes[0] = authority.id ?? 0
      bytes.writeUInt16LE(version, 5)
      return bytes
    }
    return encodeNetLevelDataMsg({
      electedPlayer: authority.id,
      levelId,
      authorityVersion: version,
      hasInitialData: false,
      levelData: Buffer.alloc(0)
    })
  }

  pushElect (levelId, target = null) {
    const bytes = this.electBytes(levelId)
    if (!bytes) return
    if (bytes[7] & 1) this.saveLevelData(levelId, bytes)
    const frame = rawFrame(bytes, 1)
    const targets = target ? [target] : this.players.listInLevel(levelId)
    for (const player of targets) this.send(player, GameMsgType.LevelDataElect, frame)
  }

  // ---- lifecycle --------------------------------------------------------

  onJoin (player) {
    this.syncStatesTo(player)
    this.pushStateToLevel(player)
  }

  onLevelChanged (player) {
    // The cached state belongs to the old level; do not replay it into the new
    // one. The client sends a fresh keyframe after entering.
    player.state = null
    this.syncStatesTo(player)
  }

  onLeave (player) {
    if (player.state) player.state = null
  }

  tick () {
    for (const player of this.players.list()) {
      if (player.gameKey === null) continue
      if (player.lastPlayerSeq === player.ackedPlayerSeq && player.lastLevelSeq === player.ackedLevelSeq) continue
      player.ackedPlayerSeq = player.lastPlayerSeq
      player.ackedLevelSeq = player.lastLevelSeq
      this.send(player, GameMsgType.DeltaAck, Buffer.from([player.ackedPlayerSeq, player.ackedLevelSeq]))
    }
  }
}

function encodeStateRecords (records) {
  const chunks = []
  for (const { id, state } of records) {
    const header = Buffer.allocUnsafe(5)
    header[0] = id
    header.writeUInt32LE(state.length, 1)
    chunks.push(header, state)
  }
  return Buffer.concat(chunks)
}
