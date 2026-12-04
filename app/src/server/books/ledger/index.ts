// The single-entry book (単式の帳簿) for the other features: import from here only. Writes go through write.ts and
// figures come from read.ts (要件 §3-2: no feature writes the tables or counts on its own). Missing a function? Ask the
// book's owner (P0, then P1) instead of adding one in your own folder.
// The design: _目録/設計/会計機能の拡張_20261203/書き込み口の形_v1.md.

export { LedgerStore, bookVersion, newLedgerId, type BookVersion, type LedgerOptions, type LinkRow, type OpeningRow, type RevisionRow } from './store.js';
export { LedgerRefused, LEDGER_REFUSALS, type LedgerRefusal } from './refusals.js';
export { LEDGER_SCHEMA, LEDGER_TABLES } from './schema.js';
export { bookMode, setBookVersion, type BookMode } from './mode.js';
export { lineKey, type StatementLineFields } from './line-key.js';
export {
  closeItemRemainder,
  createTx,
  linkLine,
  openItem,
  recategorizeTx,
  restoreTx,
  setClosedThrough,
  setOpening,
  settleItems,
  syncItems,
  unlinkLine,
  updateItem,
  updateTx,
  voidItem,
  voidTx,
  type OwnedOptions,
  type SettleEntry,
  type SettlePayment,
  type SyncResult,
  type WriteOptions,
} from './write.js';
export {
  addDays,
  balanceSheet,
  budgetStatus,
  cashbook,
  categoryTotals,
  dailyBalances,
  flowOn,
  lineLinks,
  moneyBalance,
  moneyBalances,
  openAt,
  prepaidAt,
  surplus,
  txList,
  yearCheck,
  yearMoney,
  type BalanceSheet,
  type BudgetStatusRow,
  type CashbookRow,
  type CategoryTotal,
  type LineLinkView,
  type MoneyBalanceRow,
  type OpenRow,
  type PrepaidRow,
  type TxFilter,
  type YearCheck,
  type YearMoneyRow,
} from './read.js';
// The conversion of old journals (P1): the switch and 弥生's import (P1y) plan with these; they read and write nothing.
export { compareCategoryTotals, compareDailyBalances, dayBefore, newMoneyChanges, oldMoneyChanges, planConversion, subsetSum, summarizePlan } from './convert.js';
export { conversionSourceOf, type ConversionSource } from './convert-source.js';
