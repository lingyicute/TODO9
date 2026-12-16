// Outer NetMsg ids from libBootloader.so name table 0x5df8d8.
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
  EnterGame: 17,
  PlayerSync: 17 // same wire id; pending dispatcher treats it as EnterGame, active as a roster update
})
