// 弥生との往復 after the switch to the single-entry book (版 '2', 担当 P1y, 2026-12-04): the words and shapes the
// server and the screens share. A transaction of the single-entry book goes to 弥生 in halves: the 発生 half (on the
// 発生日, the 科目's side) and the 決済 half (on the 日付, the money account's side). Each half is either in 弥生 already
// (it came from 弥生, or was sent before) or not; only the halves not in 弥生 are written, so nothing goes in twice.
// The design: _目録/設計/会計機能の拡張_20261203/P1y_弥生との往復の形_v1.md (the committee's drive).
// Synthetic data only in tests; no personal data in this file.

import type { AccountKind } from './books.js';
import type { MismatchReason } from './books-conversion.js';
import type { OpenItemKind, TxKind } from './books-ledger.js';

/** The halves of a transaction as kept: 発生・決済 of a 収入・支出, or the whole of a 移動・付け替え. */
export const YAYOI_HALVES = ['accrual', 'payment', 'whole'] as const;
export type YayoiHalf = (typeof YAYOI_HALVES)[number];

/**
 * One 弥生 journal made from a transaction: 'both' (収入・支出 with both halves in one journal, when neither is in 弥生
 * and the two days are the same), 'accrual' or 'payment' (one half, through the bridge account), 'whole' (移動・付け替え).
 */
export const YAYOI_PIECES = ['both', 'accrual', 'payment', 'whole'] as const;
export type YayoiPiece = (typeof YAYOI_PIECES)[number];
export const YAYOI_PIECE_LABELS: Record<YayoiPiece, string> = { both: '1 本', accrual: '発生', payment: '決済', whole: '1 本' };

/** The halves a piece covers (what is kept as "in 弥生" once it is written). */
export const PIECE_HALVES: Record<YayoiPiece, readonly YayoiHalf[]> = { both: ['accrual', 'payment'], accrual: ['accrual'], payment: ['payment'], whole: ['whole'] };

/**
 * The account between the two halves (つなぎの科目) when a 収入・支出 goes to 弥生 in two journals. 立替金 for an advance
 * paid back (the committee's 弥生 keeps advances on 立替金), 未払金・未収入金 for what was owed or due, 前払金・前受金 for
 * money that moved before the 発生日. The settings choose each; the default is the account of this name (no 補助科目).
 */
export const BRIDGE_ROLES = ['advance', 'payable', 'receivable', 'prepaid', 'deferred'] as const;
export type BridgeRole = (typeof BRIDGE_ROLES)[number];
export const BRIDGE_DEFAULT_NAMES: Record<BridgeRole, string> = { advance: '立替金', payable: '未払金', receivable: '未収入金', prepaid: '前払金', deferred: '前受金' };
export const BRIDGE_ROLE_LABELS: Record<BridgeRole, string> = {
  advance: '立替の返金（立替金）',
  payable: '後払いの支出（未払金）',
  receivable: 'あとから入った収入（未収入金）',
  prepaid: '先払いの支出（前払金）',
  deferred: '先に入った収入（前受金）',
};

/** What 弥生 is told to fix by hand, by kind (弥生で手で直す). */
export const YAYOI_FIX_SUBJECTS = ['half', 'tx', 'item', 'journal', 'categorized'] as const;
export type YayoiFixSubject = (typeof YAYOI_FIX_SUBJECTS)[number];

// ---- the API (P1y-2: /api/books/ledger/yayoi/…, 会計の確定, 版 '2' only: 409 ledger_inactive before the switch)

/** One 弥生 journal of the export as the preview lists it (one row of the file, 識別フラグ 2000). */
export interface YayoiLedgerEntryView {
  txId: string;
  /** T-2026-000123. */
  number: string;
  piece: YayoiPiece;
  pieceLabel: string;
  /** The day of the 弥生 journal (発生日 for the 発生 half, 日付 otherwise); the year of the export goes by it. */
  date: string;
  amountYen: number;
  /** 借方・貸方 as 弥生 gets them (科目名と補助科目). The bridge account's side reads （つなぎの科目が未設定） while none is found. */
  debit: string;
  credit: string;
  /** 摘要 without the mark. */
  memo: string;
  /** The kind of bridge account used (null: one journal for the whole). */
  bridgeRole: BridgeRole | null;
}

/** A journal that cannot be written for want of a bridge account (the export is refused while there is one). */
export interface YayoiLedgerMissingBridge {
  txId: string;
  number: string;
  piece: YayoiPiece;
  date: string;
  role: BridgeRole;
  roleLabel: string;
}

/** Something 弥生 has that changed here since: to be fixed in 弥生 by hand, then marked "fixed in 弥生". */
export interface YayoiLedgerFixView {
  subject: YayoiFixSubject;
  subjectId: string;
  /** T-2026-000123（発生）, J-000123… */
  label: string;
  date: string;
  amountYen: number;
  /** What changed, in words. */
  why: string;
  /** What it is now: sent back with "fixed in 弥生" (409 when it changed again since the screen was read). */
  digest: string;
}

export interface YayoiBridgeView {
  role: BridgeRole;
  label: string;
  defaultName: string;
  /** The account chosen in the settings (null: not chosen). */
  chosenId: string | null;
  /** The account used: the chosen one, else 立替金 of the claims' settings (advance), else the one of the default name. */
  usedId: string | null;
  usedTitle: string | null;
}

export interface YayoiBridgeSettings {
  version: number;
  bridges: YayoiBridgeView[];
  updatedAt: string | null;
  updatedByName: string | null;
}

export interface YayoiLedgerExportView {
  id: string;
  at: string;
  actorName: string;
  fiscalYear: number;
  /** The 弥生 journals written (rows of the file). */
  journals: number;
  from: string | null;
  to: string | null;
}

export interface YayoiLedgerPlan {
  fiscalYear: number;
  to: string | null;
  /** The 弥生 journals to write (each one row of the file). */
  count: number;
  entries: YayoiLedgerEntryView[];
  /** Sent back with the export: 409 when what is to be written changed since this preview. */
  planHash: string;
  missingBridges: YayoiLedgerMissingBridge[];
  unencodable: { number: string; field: string; chars: string }[];
  toFix: YayoiLedgerFixView[];
  exports: YayoiLedgerExportView[];
  bridges: YayoiBridgeSettings;
}

export interface YayoiLedgerExportResponse {
  exportId: string;
  count: number;
}

// ---- the import from 弥生 (P1y-3: /api/books/ledger/yayoi/import・imports・openings-check, 会計の確定, 版 '2' only:
// 409 ledger_inactive before the switch). A 弥生 file of 仕訳 is read, each journal told apart, the new ones planned as
// the single-entry book's rows (ledger/convert.ts's planConversion, with the book's open items offered to the payments
// in the file), and written once a person has decided what does not fit. The preview and the import take the same
// file and the same choices; the import is refused (409) when anything changed since the preview.

/**
 * What the import does with a 弥生 journal of the file:
 * - new: written (a 収入・支出・移動・付け替え, an item 未払・未収, or the payment of items);
 * - mismatch: does not fit yet: choose (組む・科目を決める・あとで・基盤で記録済み), then preview again;
 * - ours: sent from here ([KB J-…] of the old books, [KB T-…] of the single-entry book): not written;
 * - duplicate: twice in the file, or imported already;
 * - changed: imported already and changed in 弥生 since: shown with what it became here, not changed here (仮の扱い,
 *   要件 §6 の 18 の案: a person fixes the book);
 * - later: left for a later import (あとで: nothing is kept, it comes again);
 * - matched: the same money as a transaction here (基盤で記録済み): not written, and those halves of the transaction
 *   are not sent to 弥生;
 * - unreadable.
 */
export const YAYOI_IMPORT_ACTIONS = ['new', 'mismatch', 'ours', 'duplicate', 'changed', 'later', 'matched', 'unreadable'] as const;
export type YayoiImportAction = (typeof YAYOI_IMPORT_ACTIONS)[number];
export const YAYOI_IMPORT_ACTION_LABELS: Record<YayoiImportAction, string> = {
  new: '取り込む',
  mismatch: '扱いを決める',
  ours: '基盤から書き出したもの',
  duplicate: '取り込み済み・重複',
  changed: '弥生で変わった',
  later: 'あとで',
  matched: '基盤で記録済み',
  unreadable: '読めない',
};

/**
 * A 弥生 journal as the import reads it: tx (収入・支出・移動・付け替え), accrual (発生: 科目／立替金 and the like, made an
 * item), settlement (決済: 立替金／口座 and the like, pays items), other (a shape that fits none).
 */
export const YAYOI_JOURNAL_SHAPES = ['tx', 'accrual', 'settlement', 'other'] as const;
export type YayoiJournalShape = (typeof YAYOI_JOURNAL_SHAPES)[number];

/** What a person may choose for a journal: 組む and 科目を決める for a settlement only. */
export const YAYOI_IMPORT_CHOICES = ['pair', 'categorize', 'later', 'matched'] as const;
export type YayoiImportChoice = (typeof YAYOI_IMPORT_CHOICES)[number];
export const YAYOI_IMPORT_CHOICE_LABELS: Record<YayoiImportChoice, string> = { pair: '組む', categorize: '科目を決める', later: 'あとで', matched: '基盤で記録済み' };

/**
 * A person's choice for a journal of the file, by its `ref` (the row's):
 * - pair: this settlement pays exactly these items (the refs of the preview's items: an accrual of the file, or the
 *   book's open item item:<id>); their amounts add up to the settlement's;
 * - categorize: this settlement pays no item: a 収入・支出 of this 科目 (発生日 defaults to its date);
 * - later: not now;
 * - matched: the same money as these transactions of the book together (one, or several: a settlement in 弥生 of
 *   advances the book paid back one by one); their amounts add up to the journal's. Each gives its 発生 for an
 *   accrual, its 決済 for a settlement, both for a 収入・支出 journal, the whole for a 移動・付け替え.
 */
export type YayoiImportDecision =
  | { kind: 'pair'; ref: string; itemRefs: string[] }
  | { kind: 'categorize'; ref: string; categoryId: string; accrualDate?: string }
  | { kind: 'later'; ref: string }
  | { kind: 'matched'; ref: string; txIds: string[] };

/** Sent with the file, the same to the preview and to the import (the multipart field `choices`, as JSON). */
export interface YayoiImportChoices {
  /** The kind of a 科目 the file names that nothing tells (by 科目名), as on the old books' import. */
  kinds?: Record<string, AccountKind>;
  decisions?: YayoiImportDecision[];
}

/**
 * Why a journal does not fit: the conversion's reasons (books-conversion.ts), and account_kind (a new 科目 whose kind
 * is not chosen yet), account_inactive (a 科目 set not to be used), closed_period (on or before the closing day),
 * invalid_row (the single-entry book's input rules: a 相手先 too long, …).
 */
export type YayoiImportMismatchReason = MismatchReason | 'account_kind' | 'account_inactive' | 'closed_period' | 'invalid_row';

/**
 * A transaction of the book a journal may be the same money as (基盤で記録済み): the same amount on the same day (日付
 * or 発生日), or, for a settlement, a payment of an item on the same day (several may add up to it).
 */
export interface YayoiImportMatchTx {
  txId: string;
  /** T-2026-000123. */
  number: string;
  kind: TxKind;
  date: string;
  accrualDate: string;
  amountYen: number;
  memo: string;
  counterparty: string;
  /** The money account (移動: from → to), or the 科目 of a 付け替え; null when none. */
  account: string | null;
  /** Where it came from, in words (手入力・立替精算・入金確認…). */
  sourceLabel: string;
}

export interface YayoiImportRowView {
  /** The file's line the journal starts on. */
  line: number;
  /** The journal's record here (sourceRef・ownerRef, and the decisions' ref); null when unreadable. */
  ref: string | null;
  action: YayoiImportAction;
  date: string | null;
  amountYen: number | null;
  memo: string;
  /** 借方・貸方 as 弥生 has them (「旅費交通費／立替金」); empty when unreadable. */
  entry: string;
  shape: YayoiJournalShape | null;
  /** Why (a duplicate, a mismatch…), in words. */
  reason: string;
  /** What it becomes here, or what it is, in words (「支出 1 件」「未払の項目（立替金）」…). */
  becomes: string;
  /** What a person may choose for it (empty: nothing). */
  choices: YayoiImportChoice[];
  /** The choice sent for it, if any. */
  chosen: YayoiImportDecision | null;
  /** For 基盤で記録済み: the book's live transactions it may be (YayoiImportMatchTx; not from 弥生; at most 10). */
  matchTxs: YayoiImportMatchTx[];
}

export interface YayoiImportMismatchView {
  ref: string;
  line: number;
  reason: YayoiImportMismatchReason;
  note: string;
  /** For a settlement that pairs with nothing: the items it may pay (refs of `newItems`・`openItems`). */
  candidates: string[];
}

/** A transaction the import writes (source 弥生). */
export interface YayoiImportTxView {
  ref: string;
  /** The journal it comes from (the row's ref). */
  journalRef: string;
  kind: TxKind;
  date: string;
  accrualDate: string;
  amountYen: number;
  account: string | null;
  toAccount: string | null;
  category: string | null;
  toCategory: string | null;
  counterparty: string;
  memo: string;
  /** The item it pays or receives (a ref of `newItems`・`openItems`), or null. */
  itemRef: string | null;
}

/** An item: one the import opens (owner 弥生), or one of the book's open items offered to the file's payments. */
export interface YayoiImportItemView {
  /** The journal's ref for a new one; item:<id> for the book's. */
  ref: string;
  /** The book's item (null: a new one). */
  itemId: string | null;
  /** How the screen names it: the old journal's number, 弥生の…, or its 摘要. */
  label: string;
  kind: OpenItemKind;
  accrualDate: string;
  /** A new one's amount; the book's: what is left of it. */
  amountYen: number;
  category: string;
  /** The list account its payment goes through (立替金・未払金・未収入金…). */
  listAccount: string;
  counterparty: string;
  memo: string;
  department: string;
}

export interface YayoiImportPairView {
  settlementRef: string;
  itemRefs: string[];
  /** sum: proposed by the amounts adding up (a person confirms or replaces it); decision: a person's 組む. */
  pairedBy: 'sum' | 'decision';
}

/** A journal imported before and changed in 弥生 since: what it became here, for a person to fix. */
export interface YayoiImportChangedView {
  ref: string;
  line: number;
  date: string;
  amountYen: number;
  memo: string;
  /** What it became here: T-2026-000123, J-000123 (the old books), 項目… */
  targets: string[];
}

export interface YayoiImportNewAccount {
  name: string;
  sub: string;
  /** Null: nothing tells the kind; choose it (`kinds`), or the journals naming it do not fit. */
  kind: AccountKind | null;
  money: boolean;
  /** The kind came from the choices sent. */
  chosen: boolean;
}

/** What the import writes. */
export interface YayoiImportWrites {
  /** 弥生 journals written. */
  journals: number;
  txs: number;
  /** Items opened (owner 弥生). */
  items: number;
  /** Of the transactions, those that pay or receive items. */
  settled: number;
  matched: number;
  /** Journals sent from here whose 弥生 key is kept now. */
  ours: number;
}

export interface YayoiLedgerImportPreview {
  dryRun: boolean;
  encoding: 'utf-8' | 'shift_jis';
  counts: Record<YayoiImportAction, number>;
  rows: YayoiImportRowView[];
  newAccounts: YayoiImportNewAccount[];
  txs: YayoiImportTxView[];
  newItems: YayoiImportItemView[];
  /** The book's open items the file's payments may pay (組む候補), owner 移行 or 弥生 only (立替精算・入金確認… are not). */
  openItems: YayoiImportItemView[];
  pairs: YayoiImportPairView[];
  mismatches: YayoiImportMismatchView[];
  changed: YayoiImportChangedView[];
  writes: YayoiImportWrites;
  /** Sent back with the import (with the same file and choices): 409 when anything changed since. */
  planToken: string;
  /** The import's id once written (dryRun false). */
  importId: string | null;
}

export interface YayoiLedgerImportView {
  id: string;
  at: string;
  actorName: string;
  /** The file's name. */
  label: string;
  journals: number;
  txs: number;
  items: number;
  matched: number;
  ours: number;
  later: number;
}

/**
 * 弥生's opening balances (期首残高) against the book (版 '2' does not import them: the money accounts' starting
 * balances were set at the switch. 仮の扱い, 要件 §6 の 21 の案). A money account is compared with its balance at the
 * end of the day before 弥生's 期首日; another 科目 is listed, not compared.
 */
export interface YayoiOpeningsCheckRow {
  /** The file's line (0: a money account of the book that the file does not list). */
  line: number;
  account: string;
  money: boolean;
  /** Debit positive, as 弥生 has it. */
  yayoiYen: number;
  baseYen: number | null;
  /** yayoiYen − baseYen; null when not compared. */
  diffYen: number | null;
}

export interface YayoiOpeningsCheck {
  encoding: 'utf-8' | 'shift_jis';
  /** 弥生's 期首日. */
  onDate: string | null;
  /** The book's day compared (the day before). */
  asOf: string | null;
  rows: YayoiOpeningsCheckRow[];
  problems: { line: number; reason: string }[];
  /** Money accounts that differ. */
  differ: number;
}
