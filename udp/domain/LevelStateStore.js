import { StateError } from '../errors.js'

// The server is the only elector. A level's authority version advances on each
// real election; clients use it to accept a new election without replaying an
// old one. Version 0 is reserved for "never elected".
export class LevelStateStore {
  constructor ({ logger }) {
    this.logger = logger
    this.authorities = new Map()
    this.authorityVersions = new Map()
  }

  getAuthority (levelId) {
    return this.authorities.get(levelId)
  }

  getAuthorityVersion (levelId) {
    return this.authorityVersions.get(levelId) ?? 0
  }

  setAuthority (levelId, player, context = {}) {
    if (!player || (player.levelId !== undefined && player.levelId !== levelId)) {
      throw new StateError('authority player is not in level', {
        levelId,
        playerId: player?.id,
        playerLevelId: player?.levelId
      })
    }
    const previous = this.authorities.get(levelId)
    this.authorities.set(levelId, player)
    if (previous === player) return false

    const next = (this.getAuthorityVersion(levelId) + 1) & 0xffff
    this.authorityVersions.set(levelId, next || 1)
    this.logger?.info({
      levelId,
      authorityPlayerId: player.id,
      authorityVersion: next || 1,
      previousAuthorityPlayerId: context.previousAuthorityPlayerId ?? previous?.id,
      reason: context.reason
    }, 'level authority elected')
    return true
  }

  revokeAuthority (levelId, context = {}) {
    const previous = this.authorities.get(levelId)
    if (!this.authorities.delete(levelId)) return
    this.logger?.info({
      levelId,
      authorityPlayerId: previous?.id,
      reason: context.reason
    }, 'level authority revoked')
  }
}
