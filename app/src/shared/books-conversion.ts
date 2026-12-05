import type { AccountKind } from './books.js';

// The conversion of the old double-entry journals to the single-entry book (保存の単式化, P1): the types the server
// (app/src/server/books/ledger/convert.ts・switch.ts) and the screens (the switch's preview) share. Synthetic data only
// in tests; no personal data in this file.

export type Side = 'debit' | 'credit';

/** A line of an old journal (lines). */
export interface OldLine {
  side: Side;
  accountId: string;
  amountYen: number;
  partner: string;
  department: string;
}

/** Where an old journal came from (journals.source). 立替精算's ('claim') are not in the plan: A moves them. */
export type OldSource = 'manual' | 'deposit' | 'yayoi' | 'claim';

/** An old journal that is not voided. `ref` is its number (J-000123), or 弥生's key for an import. */
export interface OldJournal {
  ref: string;
  date: string;
  counterparty: string;
  memo: string;
  department: string;
  lines: OldLine[];
  /** Absent: 'manual'. A 'deposit' journal (入金から記帳) becomes the payments screen's transaction. */
  source?: OldSource;
  /** journals.source_ref: the deposit's id for a 'deposit' journal. */
  sourceRef?: string | null;
}

export interface ConvAccount {
  id: string;
  name: string;
  sub: string;
  kind: AccountKind;
  money: boolean;
}

/** The year's opening balances as the old books keep them (openings: every kind of account, debit positive). */
export interface OldOpenings {
  /** The first day of the year (the day the balances are at the start of). */
  onDate: string;
  rows: { accountId: string; amountYen: number }[];
}

/** What a person decided about a mismatch or a proposed pairing (the preview's choices). */
export type ConversionDecision =
  /** This settlement pays exactly these items (replaces or confirms the proposal). */
  | { kind: 'pair'; settlementRef: string; itemRefs: string[] }
  /** This settlement pays no item: it is a plain 収入・支出 of this category (発生日 defaults to its date). */
  | { kind: 'categorize'; settlementRef: string; categoryId: string; accrualDate?: string }
  /** The opening balance of this list account becomes an item of this category (発生日 defaults to the day before). */
  | { kind: 'openingItem'; accountId: string; categoryId: string; accrualDate?: string }
  /** The opening balance of this list account as several items, one per 科目 (the amounts add up to the balance). */
  | { kind: 'openingSplit'; accountId: string; parts: OpeningPart[] };

export interface OpeningPart {
  categoryId: string;
  amountYen: number;
  /** 摘要 of the item (default 期首残高). */
  memo?: string;
  accrualDate?: string;
}

export interface ConversionInput {
  journals: OldJournal[];
  accounts: ConvAccount[];
  openings?: OldOpenings | null;
  decisions?: ConversionDecision[];
}

export type PlanTxKind = 'income' | 'expense' | 'move' | 'reclass';

/** A transaction to write: the fields of the ledger's TxInput, plus where it came from. */
export interface PlanTx {
  /** The journal's number, with #n for the n-th part when one journal or one settlement makes several. */
  ref: string;
  journalRef: string;
  /** 'payments' for a journal booked from a deposit (入金から記帳: the payments screen changes it), else 'migration'. */
  source: 'migration' | 'payments';
  /** What the ledger keeps as the record it came from: `ref`, or the deposit's id (#n) for 'payments'. */
  sourceRef: string;
  kind: PlanTxKind;
  date: string;
  accrualDate: string;
  amountYen: number;
  accountId: string | null;
  toAccountId: string | null;
  categoryId: string | null;
  toCategoryId: string | null;
  counterparty: string;
  memo: string;
  department: string;
  /** The item this transaction settles (written with settleItems); null for a plain transaction. */
  itemRef: string | null;
}

/** A list item to open (owner 'migration'): an advance not yet repaid, an opening 未払金, … */
export interface PlanItem {
  /** The ownerRef: the journal that opened it, or opening:<account id>. */
  ref: string;
  kind: 'receivable' | 'payable';
  /** The old list account (立替金, 未払金, …) whose settlements may pay it. */
  listAccountId: string;
  accrualDate: string;
  amountYen: number;
  /** Null only with an 'opening_category' mismatch (a person has to choose it). */
  categoryId: string | null;
  counterparty: string;
  memo: string;
  department: string;
  journalRef: string | null;
}

export interface PlanOpening {
  accountId: string;
  onDate: string;
  amountYen: number;
}

export interface PlanPair {
  settlementRef: string;
  itemRefs: string[];
  pairedBy: 'sum' | 'decision';
}

export type MismatchReason =
  | 'unknown_account'
  | 'bad_line'
  | 'unbalanced'
  | 'mixed_reclass'
  | 'same_account'
  | 'split_ambiguous'
  | 'list_shape'
  | 'unpaired_settlement'
  | 'decision_invalid'
  | 'opening_category'
  | 'opening_shape'
  | 'before_opening';

export interface Mismatch {
  ref: string;
  reason: MismatchReason;
  note: string;
  /** For an unpaired settlement: the open items of its list account dated on or before it (the screen offers them). */
  candidates?: string[];
}

export interface ConversionPlan {
  txs: PlanTx[];
  items: PlanItem[];
  openings: PlanOpening[];
  pairs: PlanPair[];
  mismatches: Mismatch[];
}

export interface DailyDiff {
  accountId: string;
  date: string;
  oldYen: number;
  newYen: number;
}

export interface CategoryDiff {
  categoryId: string;
  /** Signed the way money flows: income +, expense −. A category's 実績 is this for income and minus this for expense. */
  oldYen: number;
  newYen: number;
  /** The journals (or opening:<id>) whose part in this category differs: the breakdown a person reads. */
  refs: string[];
}

export interface PlanSummary {
  journals: number;
  txs: Record<PlanTxKind, number>;
  items: { total: number; settled: number; open: number };
  pairs: { sum: number; decision: number };
  mismatches: Partial<Record<MismatchReason, number>>;
}

// ---- the switch's preview (GET /api/books/conversion)

export interface StoredDecisions {
  version: number;
  decisions: ConversionDecision[];
  updatedAt: string | null;
  updatedBy: string | null;
}

export interface ConversionBlocker {
  key: string;
  message: string;
}

export interface ConversionPreview {
  version: '1' | '2';
  switchedAt: string | null;
  /** What the switch is given: the plan (and the journals left to the steps) the person read. */
  planHash: string;
  summary: PlanSummary;
  notes: string[];
  /** What stops the switch; empty: it may be run. */
  blockers: ConversionBlocker[];
  plan: ConversionPlan;
  /** The old journals the screen shows next to a mismatch, a pairing or an item (by their number). */
  journals: Record<string, OldJournal>;
  /** Each money account's days that differ (at most 200). */
  dailyDiffs: DailyDiff[];
  dailyDiffCount: number;
  /** The categories whose year total differs, and the journals that make it (要件 §4 P1: every difference explained). */
  categoryDiffs: { fiscalYear: number; rows: CategoryDiff[] }[];
  claimJournals: string[];
  depositLinks: { booked: number; marked: number };
  /** Rows already in the single-entry book (all 0 before the switch). */
  ledgerRows: number;
  /** Planned rows the ledger's input checks refuse (a text too long, a record number of another form…). */
  invalidRows: { ref: string; message: string }[];
  decisions: StoredDecisions;
}
