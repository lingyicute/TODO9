import { PacketIds } from '../../protocol/PacketIds.js'
import { AdmissionError } from '../../errors.js'

export class JoinService {
  constructor ({ players, broadcaster, logger, onEvict }) {
    Object.assign(this, { players, broadcaster, logger, onEvict })
  }

  roster () {
    return this.players.list().map(player => ({
      netId: player.id,
      uuid: player.uuid,
      uuid2: player.uuid2,
      levelId: player.levelId
    }))
  }

  rosterPacket () {
    return { id: PacketIds.EnterGame, payload: { players: this.roster() } }
  }

  join (session, payload) {
    if (session.player) return
    const previous = this.players.getByUuid(payload.uuid.toString())
    const replacing = previous && previous.session !== session
    if (this.players.size - (replacing ? 1 : 0) >= this.players.maxPlayers) throw new AdmissionError()
    if (replacing) {
      this.players.removeBySession(previous.session)
      this.onEvict(previous)
    }

    const player = this.players.add({
      session,
      uuid: payload.uuid,
      uuid2: payload.sessionUuid,
      levelId: payload.levelId,
      netVersion: payload.netVersion,
      levelChangeCount: payload.levelChangeCount,
      id: previous?.id
    })
    session.player = player

    // Pending id 17 makes the new client enter; the active id 17 handler on
    // every other client applies the same roster as an add/remove/update.
    const enterGame = this.rosterPacket()
    this.broadcaster.send(session, enterGame)
    this.broadcaster.broadcast(enterGame, { exceptSession: session })

    this.logger.info({}, `player ${player.id} joined (${payload.uuid})`)
    return player
  }
}
