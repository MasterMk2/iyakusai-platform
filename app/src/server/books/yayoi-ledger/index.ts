// 弥生との往復 after the switch to the single-entry book (版 '2', 担当 P1y). The old books' 弥生 (版 '1') stays in
// routes.ts・store.ts・yayoi.ts as it is. The design: _目録/設計/会計機能の拡張_20261203/P1y_弥生との往復の形_v1.md.
// Registered from tables.ts (schema.ts) and ledger/switch.ts (revert.ts) directly, not through this file.

export { YAYOI_LEDGER_SCHEMA, YAYOI_LEDGER_TABLES } from './schema.js';
export { LEGACY_IN_YAYOI, LegacyJournals, legacyMarkOf, type LegacyItemOrigin, type LegacyJournal, type LegacyMark } from './legacy.js';
export {
  bridgeRoleOf,
  entryDigest,
  entryOf,
  exportJournalOf,
  halvesInYayoi,
  needsBridge,
  pieceDigest,
  piecesToWrite,
  yayoiMemoOf,
  type HalfFacts,
  type HalvesInYayoi,
  type TxForYayoi,
  type YayoiEntry,
} from './halves.js';
export { BRIDGE_SETTING, canBridge, resolveBridges, storedBridges, type ResolvedBridge, type StoredBridges } from './bridges.js';
export { yayoiLedgerRevertCheck } from './revert.js';
export { keptHalves, yayoiStates, type KeptHalf, type TxYayoiState } from './state.js';
