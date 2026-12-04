// 弥生との往復 after the switch to the single-entry book (版 '2', 担当 P1y, 2026-12-04): the words and shapes the
// server and the screens share. A transaction of the single-entry book goes to 弥生 in halves: the 発生 half (on the
// 発生日, the 科目's side) and the 決済 half (on the 日付, the money account's side). Each half is either in 弥生 already
// (it came from 弥生, or was sent before) or not; only the halves not in 弥生 are written, so nothing goes in twice.
// The design: _目録/設計/会計機能の拡張_20261203/P1y_弥生との往復の形_v1.md (the committee's drive).
// Synthetic data only in tests; no personal data in this file.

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
