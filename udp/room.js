// Single-room UDP (ENet) game server for the Sky 0.35.6 client.
import { Server } from 'sky-enet'
import { PacketCodec } from './protocol/PacketCodec.js'
import { PacketIds } from './protocol/PacketIds.js'
import { PlayerStore } from './domain/PlayerStore.js'
import { LevelStateStore } from './domain/LevelStateStore.js'
import { JoinService } from './features/join/JoinService.js'
import { LevelService } from './features/level/LevelService.js'
import { GameMessageService } from './features/gamemsg/GameMessageService.js'
import { AdmissionError } from './errors.js'

const MAX_PLAYERS = 8
const MAX_PACKET_BYTES = 0x2121
const BAD_PACKET_LIMIT = 8
const stamp = level => (fields, msg) => console.log(`[udp ${level}]`, msg ?? '', fields?.err?.message ?? '')
export const logger = { info: stamp('info'), warn: stamp('warn'), error: stamp('error'), debug () {} }

// `allow(uuid, token)` decides who may join: a known account presenting its own 32-byte
// token (the `sig` from move_to_game). Friends can see each other's UUIDs, so a UUID alone proves nothing.
export async function startRoom ({ host = '0.0.0.0', port = 19133, allow = () => true } = {}) {
  const codec = new PacketCodec()
  const sessions = new Map() // peerId -> session
  const players = new PlayerStore({ maxPlayers: MAX_PLAYERS })
  const levels = new LevelStateStore({ logger })
  const server = await Server.create({ ip: host, port, maxPeer: 16, channelLimit: 1, checksum: true })

  const send = (session, packet) => server.send(session.peerId, 0, codec.encodeServer(packet), true)
  const broadcaster = {
    send,
    broadcast (packet, { exceptSession } = {}) {
      for (const session of sessions.values()) {
        if (!session.player || session === exceptSession) continue
        // One unreachable peer must not stop the packet reaching everybody else, nor fail the action of whoever triggered it.
        try { send(session, packet) } catch (error) { logger.warn({ err: error }, 'broadcast failed') }
      }
    }
  }

  const gameMessages = new GameMessageService({ players, levels, broadcaster, logger })
  const levelService = new LevelService({ players, levels, broadcaster, logger, gameMessages })

  const finalizeSession = (session, { disconnect = false, removedPlayer } = {}) => {
    if (!session || session.finalized) return
    session.finalized = true
    if (sessions.get(session.peerId) === session) sessions.delete(session.peerId)
    const player = players.removeBySession(session) ?? removedPlayer
    if (player) {
      levelService.release(player)
      broadcaster.broadcast({ id: PacketIds.PlayerLeft, payload: { playerId: player.id, reason: 0 } })
    }
    if (disconnect) { try { server.disconnectNow(session.peerId, 0) } catch {} } // the peer may already be gone; never throw from a timer or event handler
  }

  const joinService = new JoinService({
    players,
    broadcaster,
    logger,
    onEvict: player => finalizeSession(player.session, { disconnect: true, removedPlayer: player })
  })

  const reject = session => { if (++session.badPackets >= BAD_PACKET_LIMIT) finalizeSession(session, { disconnect: true }) }
  let nextSessionId = 1

  server.on('connect', ({ peer }) => {
    if (sessions.has(peer)) return
    const session = { id: nextSessionId++, peerId: peer, player: null, connMagic: null, badPackets: 0 }
    sessions.set(peer, session)
    // The client sends JoinGame only after it receives this empty Connect message (handler 0x1aca1ac).
    try { send(session, { id: PacketIds.Connect, payload: {} }) } catch {}
    setTimeout(() => { if (!session.player) finalizeSession(session, { disconnect: true }) }, 10_000).unref()
  })

  server.on('receive', ({ peer, data }) => {
    const session = sessions.get(peer)
    if (!session) return
    if (data.length > MAX_PACKET_BYTES) return reject(session)
    let packet
    try { packet = codec.decodeClient(data) } catch { return reject(session) }

    if (session.connMagic === null) {
      if (packet.id !== PacketIds.JoinGame) return reject(session)
      session.connMagic = packet.token
    } else if (packet.token !== session.connMagic) return reject(session)
    if (packet.unknown) {
      // No packet class is registered for Disconnect, so it always arrives as `unknown`; the Disconnect branch below could never
      // run and a client that said goodbye stayed in the roster until the ENet timeout.
      if (packet.id === PacketIds.Disconnect && session.player) finalizeSession(session, { disconnect: true })
      return
    }

    try {
      if (!session.player) {
        if (packet.id !== PacketIds.JoinGame) return
        if (!allow(packet.payload.uuid.toString(), packet.payload.sessionToken)) {
          logger.warn({}, 'join refused: unknown account or bad session token')
          return finalizeSession(session, { disconnect: true })
        }
        const player = joinService.join(session, packet.payload)
        gameMessages.seedLevel(player, packet.payload)
        levelService.ensureAuthority(player.levelId, player)
        gameMessages.onJoin(player)
        return
      }

      if (packet.id === PacketIds.LevelUpdate) levelService.changeLevel(session, packet.payload)
      else if (packet.id === PacketIds.GameMsg) gameMessages.handle(session, packet.payload)
      else if (packet.id === PacketIds.NetTimePing) {
        send(session, {
          id: PacketIds.NetTimePong,
          payload: { requestId: packet.payload.requestId, serverTime: Date.now() / 1000, offset: 0 }
        })
      }
    } catch (error) {
      if (error instanceof AdmissionError) return finalizeSession(session, { disconnect: true })
      logger.warn({ err: error }, 'packet failed')
      reject(session)
    }
  })

  server.on('disconnect', ({ peer }) => finalizeSession(sessions.get(peer)))
  server.on('error', error => { console.error('[udp] transport failed', error); process.exit(1) })

  const ready = new Promise(resolve => server.once('ready', resolve))
  const listening = server.listen().catch(error => { console.error('[udp] transport failed', error); process.exit(1) })
  await ready
  const tick = setInterval(() => {
    try { gameMessages.tick() } catch (error) { logger.error({ err: error }, 'tick failed') }
  }, 100)
  logger.info({}, `room listening on udp ${host}:${port}`)
  const kick = uuid => { const player = players.getByUuid(uuid); if (player) finalizeSession(player.session, { disconnect: true }) }
  return { kick, stop: async () => { clearInterval(tick); server.stop(); await listening; server.destroy() } }
}
