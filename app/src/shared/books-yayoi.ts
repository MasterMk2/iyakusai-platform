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
