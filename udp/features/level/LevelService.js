import { PacketIds } from '../../protocol/PacketIds.js'

// The server owns the level authority election; clients only stream data when
// they are the elected player. Player state/level snapshots are terminated and
// re-emitted by GameMessageService.
export class LevelService {
  constructor ({ players, levels, broadcaster, logger, gameMessages }) {
    Object.assign(this, { players, levels, broadcaster, logger, gameMessages })
  }

  ensureAuthority (levelId, preferred) {
    const active = this.players.listInLevel(levelId)
    if (!active.length) {
      if (this.levels.getAuthority(levelId)) this.levels.revokeAuthority(levelId, { reason: 'level_empty' })
      return undefined
    }
    let authority = this.levels.getAuthority(levelId)
    let changed = false
    if (!authority || !active.includes(authority)) {
      authority = preferred && active.includes(preferred) ? preferred : active[0]
      changed = this.levels.setAuthority(levelId, authority, {
        previousAuthorityPlayerId: this.levels.getAuthority(levelId)?.id,
        reason: 'ensure_authority'
      })
    }
    // A new election goes to the whole level; an unchanged election is only
    // sent to the player who just joined and needs the current keyframe.
    if (changed) this.gameMessages.pushElect(levelId)
    else if (preferred && active.includes(preferred)) this.gameMessages.pushElect(levelId, preferred)
    return authority
  }

  changeLevel (session, payload) {
    const player = this.players.getBySession(session)
    if (!player) return
    const oldLevelId = player.levelId
    if (Number.isFinite(payload.levelChangeCount)) {
      const advance = ((payload.levelChangeCount & 0xff) - player.lvSeq + 256) & 0xff
      if (advance >= 128 || (advance === 0 && oldLevelId !== payload.levelId)) return
    }
    player.changeLevel(payload.levelId, payload.netVersion, payload.levelChangeCount)
    if (oldLevelId === player.levelId) return

    const packet = { id: PacketIds.PlayerChangedLevel, payload: { playerId: player.id, levelId: player.levelId } }
    for (const target of this.players.list()) {
      if (target.session !== session) this.broadcaster.send(target.session, packet)
    }

    this.ensureAuthority(player.levelId, player)
    this.gameMessages.onLevelChanged(player)
    if (this.levels.getAuthority(oldLevelId) === player) this.levels.revokeAuthority(oldLevelId, { reason: 'authority_left_level' })
    if (this.players.listInLevel(oldLevelId).length) this.ensureAuthority(oldLevelId)
  }

  release (player) {
    const levelId = player.levelId
    if (this.levels.getAuthority(levelId) === player) this.levels.revokeAuthority(levelId, { reason: 'player_disconnected' })
    this.gameMessages.onLeave(player)
    this.ensureAuthority(levelId)
  }
}
