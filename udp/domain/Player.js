import { SnapshotReader } from '../protocol/snapshot/SnapshotReader.js'
import { SnapshotWriter } from '../protocol/snapshot/SnapshotWriter.js'

export class Player {
  constructor ({ id, uuid, uuid2, session, levelId, netVersion, levelChangeCount = 0 }) {
    this.id = id
    this.uuid = uuid
    this.uuid2 = uuid2
    this.session = session
    this.levelId = levelId ?? 0
    this.netVersion = netVersion
    this.lvSeq = levelChangeCount & 0xff
    this.gameKey = null
    this.outbox = []
    this.playerReader = new SnapshotReader()
    this.levelReader = new SnapshotReader()
    this.playerWriter = new SnapshotWriter()
    this.levelWriter = new SnapshotWriter()
    this.lastPlayerSeq = 0
    this.lastLevelSeq = 0
    this.ackedPlayerSeq = 0
    this.ackedLevelSeq = 0
    this.state = null
  }

  changeLevel (levelId, netVersion = this.netVersion, levelChangeCount = undefined) {
    this.levelId = levelId
    this.lvSeq = Number.isFinite(levelChangeCount) ? (levelChangeCount & 0xff) : ((this.lvSeq + 1) & 0xff)
    this.netVersion = netVersion
  }
}
