// The reports of the single-entry book (版 '2', 担当 P1-5, 2026-12-04): 残高と予算 (the money in each account on a day
// and over the year, the year's income and spending per 科目 against the budget), 出納帳 (one account's book by 日付
// with its balance after each row), 未収・未払 and 貸借対照表 on a day with the year's check, and 期首 (each account's
// starting balance) with 締めの日. The server only names what ledger/read.ts counts (数え方の定義, 書き込み口の形 §5):
// nothing here or on the screens counts on its own. Synthetic data only in tests; no personal data in this file.

import type { ItemOwner, OpenItemKind, TxKind, TxSource } from './books-ledger.js';

/** Who keeps an item of 未収・未払, as the screens say it. */
export const REPORT_OWNER_LABELS: Record<ItemOwner, string> = {
  payments: '入金確認（請求）',
  claim: '立替精算',
  bill: '届いた請求書',
  cash: '現金',
  purchase: '購入申請',
  migration: '前の帳簿から移したもの',
  yayoi: '弥生から取り込んだもの',
};

// ---- 残高と予算 (GET /api/books/ledger/report)

export interface ReportBalanceRow {
  accountId: string;
  title: string;
  /** The balance at the end of `asOf`. */
  balanceYen: number;
}

export interface ReportYearMoneyRow {
  accountId: string;
  title: string;
  /** At the end of the day before the year. */
  openingYen: number;
  inYen: number;
  outYen: number;
  /** At the end of the year's last day. */
  closingYen: number;
}

export interface ReportCategoryRow {
  categoryId: string;
  title: string;
  kind: 'income' | 'expense';
  group: string;
  fromTxYen: number;
  fromItemsYen: number;
  actualYen: number;
}

export interface ReportBudgetRow {
  accountName: string;
  kind: 'income' | 'expense';
  group: string;
  budgetYen: number | null;
  actualYen: number;
  committedYen: number;
  remainingYen: number | null;
}

export interface LedgerReport {
  fiscalYear: number;
  from: string;
  to: string;
  /** The day the balances are of (its end): asked for, or today within the year. */
  asOf: string;
  today: string;
  closedThrough: string | null;
  balances: ReportBalanceRow[];
  balancesTotalYen: number;
  yearMoney: ReportYearMoneyRow[];
  surplus: { incomeYen: number; expenseYen: number; surplusYen: number };
  categories: ReportCategoryRow[];
  budget: ReportBudgetRow[];
  /** The budget as entered (科目名 → 円), for the editor (PUT /api/books/budget). */
  budgetLines: { accountName: string; amountYen: number }[];
  /** The names of income and spending 科目 a budget can be set for. */
  budgetNames: { name: string; kind: 'income' | 'expense'; group: string; active: boolean }[];
}

// ---- 出納帳 (GET /api/books/ledger/cashbook)

export interface CashbookAccount {
  accountId: string;
  title: string;
  active: boolean;
}

export interface CashbookLine {
  txId: string;
  number: string;
  date: string;
  accrualDate: string;
  kind: TxKind;
  kindLabel: string;
  source: TxSource;
  sourceLabel: string;
  counterparty: string;
  memo: string;
  department: string;
  /** The 科目, or for a 移動 the other account ("普通預金 → 現金"). */
  what: string;
  inYen: number;
  outYen: number;
  balanceYen: number;
}

export interface LedgerCashbook {
  accounts: CashbookAccount[];
  /** Null when there is no money account yet. */
  account: CashbookAccount | null;
  from: string;
  to: string;
  /** At the end of the day before `from` (the account's 期首 when it starts inside the range). */
  openingYen: number;
  rows: CashbookLine[];
  /** At the end of `to`. */
  closingYen: number;
}

// ---- 未収・未払 (GET /api/books/ledger/open-items)

export interface OpenItemLine {
  kind: OpenItemKind;
  kindLabel: string;
  via: 'item' | 'tx';
  id: string;
  /** Who keeps it: the feature's name, or for a transaction its number and where it came from. */
  ownerLabel: string;
  accrualDate: string;
  /** For a transaction: the day its money moved (after the day asked for). */
  moneyDate: string | null;
  openYen: number;
  categoryTitle: string;
  counterparty: string;
  memo: string;
  department: string;
}

export interface PrepaidLine {
  kind: 'prepaid' | 'deferred';
  kindLabel: string;
  txId: string;
  number: string;
  date: string;
  accrualDate: string;
  amountYen: number;
  categoryTitle: string;
  counterparty: string;
  memo: string;
}

export interface LedgerOpenItems {
  date: string;
  receivable: OpenItemLine[];
  payable: OpenItemLine[];
  receivableYen: number;
  payableYen: number;
  prepaid: PrepaidLine[];
}

// ---- 貸借対照表 (GET /api/books/ledger/balance-sheet)

export interface LedgerBalanceSheet {
  date: string;
  fiscalYear: number;
  moneyYen: number;
  receivableYen: number;
  prepaidYen: number;
  assetsYen: number;
  payableYen: number;
  deferredYen: number;
  liabilitiesYen: number;
  netYen: number;
  byAccount: ReportBalanceRow[];
  /** The check of the fiscal year (検算): the change of 正味財産 against the year's 収支差額. */
  check: {
    fiscalYear: number;
    from: string;
    to: string;
    netStartYen: number;
    netEndYen: number;
    surplusYen: number;
    differenceYen: number;
    openingsAddedYen: number;
    unexplainedYen: number;
  };
}

// ---- 期首と締め (GET /api/books/ledger/openings, PUT …/openings/:accountId, PUT …/closed-through)

export interface LedgerChangeView {
  at: string;
  actorName: string;
  /** What changed, in words. */
  text: string;
  reason: string;
}

export interface OpeningView {
  accountId: string;
  title: string;
  active: boolean;
  /** Null: no 期首 yet (the balance starts at 0 before its first transaction). */
  onDate: string | null;
  amountYen: number | null;
  /** 0 when there is none (the version a first save sends). */
  version: number;
  updatedAt: string | null;
  updatedByName: string | null;
  /** The 日付 of the account's first live transaction: a 期首 must be on or before it. */
  firstTxDate: string | null;
  history: LedgerChangeView[];
}

export interface LedgerOpenings {
  accounts: OpeningView[];
  closedThrough: string | null;
  closedHistory: LedgerChangeView[];
}
