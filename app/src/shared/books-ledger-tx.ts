// The books screen after the switch (版 '2', 担当 P1-4, 2026-12-04): the transactions of the single-entry book as the
// screen shows them (帳簿), and the entry form's input (記帳). The routes are /api/books/ledger/tx… (ledger-screens/
// tx-routes.ts); the rules of a transaction are in books-ledger.ts (TxInput) and the writes in ledger/write.ts.
// The design: _目録/設計/会計機能の拡張_20261203/版2の画面の入口_v1.md (the committee's drive).

import type { ReceiptView } from './books.js';
import type { ItemKind, ItemOwner, TxKind, TxSource } from './books-ledger.js';

/** One transaction with the names the screen shows (口座・科目 by their titles, people by their names). */
export interface TxView {
  id: string;
  /** The receipts on it, in the list only (2026-12-05: 領収書 N on the row). */
  receiptCount?: number;
  /** T-2026-000123 (the fiscal year of 発生日). */
  number: string;
  fiscalYear: number;
  kind: TxKind;
  kindLabel: string;
  /** 日付: the day the money moved. */
  date: string;
  /** 発生日: the day the income or the spending arose (the year goes by it). */
  accrualDate: string;
  amountYen: number;
  /** 収入・支出: the money account; 移動: the one the money left. */
  accountId: string | null;
  accountTitle: string | null;
  /** 移動: the one the money went to. */
  toAccountId: string | null;
  toAccountTitle: string | null;
  /** 収入・支出: the 科目; 付け替え: the one the amount left. */
  categoryId: string | null;
  categoryTitle: string | null;
  /** 付け替え: the one the amount went to. */
  toCategoryId: string | null;
  toCategoryTitle: string | null;
  counterparty: string;
  memo: string;
  department: string;
  source: TxSource;
  sourceLabel: string;
  sourceRef: string | null;
  /** The item (未収・未払) it paid or received, if any. */
  itemId: string | null;
  voided: boolean;
  voidReason: string;
  voidedAt: string | null;
  voidedByName: string | null;
  version: number;
  createdAt: string;
  createdByName: string;
  updatedAt: string;
  updatedByName: string;
  /**
   * 直す・取り消す・取り消しを戻す on this screen: what it made itself (手入力), the converted ones (移行) and 弥生's. The
   * rest is changed on the screen that made it (立替精算・入金確認…); `editElsewhere` says which.
   */
  editableHere: boolean;
  editElsewhere: string | null;
  /** 科目を直す: whatever made it (not a 移動, which has no 科目; not a withdrawn one). */
  recategorizable: boolean;
}

export interface TxListResponse {
  fiscalYear: number;
  /** Newest first (日付, then the order put in). */
  txs: TxView[];
  total: number;
  /** The departments written on the year's transactions (for the filter). */
  departments: string[];
  /** 締めの日: nothing on or before it changes (null: not closed). */
  closedThrough: string | null;
}

/** A field changed by one revision, as the screen reads it (口座・科目 by title, amounts in yen). */
export interface TxChangeView {
  field: string;
  label: string;
  before: string;
  after: string;
}

export interface TxRevisionView {
  id: number;
  at: string;
  actorName: string;
  /** created・updated・recategorized・voided・restored. */
  action: string;
  actionLabel: string;
  reason: string;
  changes: TxChangeView[];
}

/** The item (未収・未払) a transaction paid or received. */
export interface TxItemView {
  id: string;
  kind: ItemKind;
  kindLabel: string;
  owner: ItemOwner;
  ownerLabel: string;
  ownerRef: string;
  accrualDate: string;
  amountYen: number;
  settledYen: number;
  openYen: number;
  state: 'open' | 'settled' | 'voided';
  counterparty: string;
  memo: string;
}

/** The statement line a transaction is tied to (明細との結び付け): its money cannot change until it is untied. */
export interface TxLinkView {
  lineKind: 'statement' | 'payments_deposit';
  lineKindLabel: string;
  lineDate: string;
  direction: 'in' | 'out';
  lineAmountYen: number;
  note: string;
  linkedAt: string;
  linkedByName: string;
}

export interface TxDetailResponse {
  tx: TxView;
  /** Newest first. */
  revisions: TxRevisionView[];
  item: TxItemView | null;
  link: TxLinkView | null;
  closedThrough: string | null;
  /** Its receipts (2026-12-05): sent from the entry form or the opened transaction, or attached from 証憑. */
  receipts: ReceiptView[];
}

/** What the entry form sends (記帳・直す). The server adds the source (手入力) and refuses the fields of another kind. */
export interface TxDraft {
  kind: TxKind;
  date: string;
  /** Omitted or empty: the same as the date (移動・付け替え always are). */
  accrualDate?: string | null;
  amountYen: number;
  accountId: string | null;
  toAccountId: string | null;
  categoryId: string | null;
  toCategoryId: string | null;
  counterparty: string;
  memo: string;
  department: string;
}

export const ITEM_OWNER_LABELS: Record<ItemOwner, string> = {
  payments: '入金確認の請求',
  claim: '立替精算',
  bill: '届いた請求書',
  cash: '現金',
  purchase: '購入申請',
  migration: '移行（前の帳簿から）',
  yayoi: '弥生から',
};
