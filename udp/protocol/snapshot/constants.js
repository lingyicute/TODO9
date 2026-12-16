// Size limit of a decoded snapshot, for both PlayerState and NetLevelData.
export const SNAPSHOT_MAX_DATA_BYTES = 0x2100

// Largest NetLevelData body (after its fixed header); separate from the snapshot limit above.
export const NET_LEVEL_DATA_MAX_BYTES = 0x2000

// The client never sends a serialized PlayerState of 0x4b6 bytes or more.
export const PLAYER_STATE_MAX_BYTES = 0x4b5
