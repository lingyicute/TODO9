// Outer NetMsg ids, from the name table at 0x5df8d8 in libBootloader.so.
export const PacketIds = Object.freeze({
  Connect: 0,
  Disconnect: 1,
  Kick: 2,
  JoinGame: 3,
  LevelUpdate: 4,
  PlayerLeft: 7,
  PlayerChangedLevel: 8,
  MoveGame: 9,
  MoveResult: 10,
  CancelMove: 11,
  NetTimePing: 12,
  NetTimePong: 13,
  GameMsg: 14,
  EnterGame: 17 // before joining it enters the room; once joined it is a roster update
})
