import { createHash } from 'node:crypto';
import type { AccountKind } from '../../../shared/books.js';
import type { ItemKind, ItemOwner, Tx, TxKind } from '../../../shared/books-ledger.js';
import type { BridgeRole, YayoiHalf, YayoiPiece } from '../../../shared/books-yayoi.js';
import { taxOf, type AccountRow } from '../store.js';
import { ledgerMarkNumber, type ExportJournal } from '../yayoi.js';

// A transaction of the single-entry book as 弥生 journals (P1y, 2026-12-04). Pure functions: no table is read here.
// A 収入・支出 has two halves: 発生 (on the 発生日, the 科目's side) and 決済 (on the 日付, the money account's side). Each
// half is in 弥生 already or not; only what is not goes to 弥生, so nothing is in 弥生 twice:
//   neither in 弥生 and the same day → one journal (科目／口座); different days → two, through a bridge account
//   (発生日「科目／つなぎ」, 日付「つなぎ／口座」); one in 弥生 → the other alone; both → nothing.
// 収入 goes the other way round (口座／科目). 移動・付け替え are one journal, whole. Debit and credit come from the kind
// of the transaction, not of the 科目 (an expense 科目 on a 収入 is written the same way).

export interface HalvesInYayoi {
  accrual: boolean;
  payment: boolean;
}

/** What tells whether 弥生 has a half (each from the old books, the item, or P1y's own record). */
export interface HalfFacts {
  /** The transaction's own record is in 弥生: it came from 弥生, or its old journal was from 弥生 or sent. */
  ownInYayoi: boolean;
  /** The 発生 of the item it paid or received is in 弥生 (old journal, opening balance, from 弥生). Null: no item. */
  itemInYayoi: boolean | null;
  /** The halves sent (or matched) after the switch (yayoi_ledger_halves). */
  kept: ReadonlySet<YayoiHalf>;
}

/**
 * Which halves 弥生 has. A transaction that paid an item takes its 発生 from the item; one that did not had both halves
 * in its own record. A half kept under another kind (the transaction's kind changed since) counts as there: what was
 * sent is not sent again, and the change goes to 弥生で手で直す.
 */
export function halvesInYayoi(kind: TxKind, f: HalfFacts): HalvesInYayoi {
  if (kind === 'move' || kind === 'reclass') {
    const whole = f.ownInYayoi || f.kept.size > 0;
    return { accrual: whole, payment: whole };
  }
  if (f.kept.has('whole')) return { accrual: true, payment: true };
  return {
    accrual: (f.itemInYayoi === null ? f.ownInYayoi : f.itemInYayoi) || f.kept.has('accrual'),
    payment: f.ownInYayoi || f.kept.has('payment'),
  };
}

/** The pieces to write: one journal when neither half is in 弥生 and the days are the same, else a half each. */
export function piecesToWrite(tx: Pick<Tx, 'kind' | 'date' | 'accrualDate'>, has: HalvesInYayoi): YayoiPiece[] {
  if (tx.kind === 'move' || tx.kind === 'reclass') return has.accrual || has.payment ? [] : ['whole'];
  if (has.accrual && has.payment) return [];
  if (!has.accrual && !has.payment) return tx.date === tx.accrualDate ? ['both'] : ['accrual', 'payment'];
  return has.accrual ? ['payment'] : ['accrual'];
}

/** A piece needs the bridge account (a half alone). */
export const needsBridge = (piece: YayoiPiece) => piece === 'accrual' || piece === 'payment';

/**
 * The kind of bridge a half of this transaction goes through: an advance paid back (立替精算's item) → 立替金; another
 * item → 未払金 or 未収入金 by its kind; no item → 未払金・未収入金 when the money moved after the 発生日, 前払金・前受金
 * when before. (An item whose old list account is known uses that account instead: see export.ts.)
 */
export function bridgeRoleOf(tx: Pick<Tx, 'kind' | 'date' | 'accrualDate'>, item: { kind: ItemKind; owner: ItemOwner } | null): BridgeRole {
  if (item) return item.owner === 'claim' ? 'advance' : item.kind === 'receivable' ? 'receivable' : 'payable';
  const income = tx.kind === 'income';
  if (tx.accrualDate <= tx.date) return income ? 'receivable' : 'payable';
  return income ? 'deferred' : 'prepaid';
}

export type TxForYayoi = Pick<Tx, 'id' | 'number' | 'kind' | 'date' | 'accrualDate' | 'amountYen' | 'accountId' | 'toAccountId' | 'categoryId' | 'toCategoryId' | 'counterparty' | 'memo'>;

/** One 弥生 journal of two lines made from a transaction. */
export interface YayoiEntry {
  txId: string;
  /** T-2026-000123. */
  number: string;
  piece: YayoiPiece;
  date: string;
  debitId: string | null;
  creditId: string | null;
  /** The side of the bridge account (null: no bridge). Its id is null while no bridge was found. */
  bridgeSide: 'debit' | 'credit' | null;
  amountYen: number;
  memo: string;
}

/** 摘要 as 弥生 gets it: the memo and the 相手先 (as the old books' export does), then the mark (yayoi.ts). */
export const yayoiMemoOf = (tx: Pick<Tx, 'memo' | 'counterparty'>) => (tx.counterparty && !tx.memo.includes(tx.counterparty) ? `${tx.memo} ${tx.counterparty}`.trim() : tx.memo);

/**
 * The 弥生 journal of one piece, or null when the piece does not fit the transaction's kind (a piece kept from before
 * the kind was changed). `bridgeId` is the bridge account of a half (null while none is found).
 */
export function entryOf(tx: TxForYayoi, piece: YayoiPiece, bridgeId: string | null, kindOf: (accountId: string) => AccountKind | undefined): YayoiEntry | null {
  const base = { txId: tx.id, number: tx.number, piece, amountYen: tx.amountYen, memo: yayoiMemoOf(tx) };
  if (tx.kind === 'move' || tx.kind === 'reclass') {
    if (piece !== 'whole') return null;
    if (tx.kind === 'move') return { ...base, date: tx.date, debitId: tx.toAccountId, creditId: tx.accountId, bridgeSide: null };
    // 付け替え: the amount leaves 科目 (categoryId) for 先の科目 (toCategoryId). 支出どうし: 先／元; 収入どうし: 元／先.
    const income = tx.categoryId ? kindOf(tx.categoryId) === 'income' : false;
    return { ...base, date: tx.date, debitId: income ? tx.categoryId : tx.toCategoryId, creditId: income ? tx.toCategoryId : tx.categoryId, bridgeSide: null };
  }
  const income = tx.kind === 'income';
  if (piece === 'both') return { ...base, date: tx.date, debitId: income ? tx.accountId : tx.categoryId, creditId: income ? tx.categoryId : tx.accountId, bridgeSide: null };
  if (piece === 'accrual') return { ...base, date: tx.accrualDate, debitId: income ? bridgeId : tx.categoryId, creditId: income ? tx.categoryId : bridgeId, bridgeSide: income ? 'debit' : 'credit' };
  if (piece === 'payment') return { ...base, date: tx.date, debitId: income ? tx.accountId : bridgeId, creditId: income ? bridgeId : tx.accountId, bridgeSide: income ? 'credit' : 'debit' };
  return null;
}

/**
 * What a piece says, to see later whether the transaction changed since it went to 弥生: the day, the accounts other
 * than the bridge, the amount and 摘要. The bridge account is left out, so that changing the settings of the bridge
 * accounts (or an account's name) does not put every journal sent before on the list to fix by hand.
 */
export function entryDigest(e: YayoiEntry): string {
  const debit = e.bridgeSide === 'debit' ? '' : (e.debitId ?? '');
  const credit = e.bridgeSide === 'credit' ? '' : (e.creditId ?? '');
  return createHash('sha256').update(JSON.stringify([e.piece, e.date, debit, credit, e.amountYen, e.memo])).digest('hex').slice(0, 32);
}

/**
 * The digest of a piece as the transaction is now ('voided' when withdrawn, 'unfit:…' when its kind changed, 'split'
 * when one journal for both halves no longer fits because the 発生日 moved off the 日付: 弥生 has it in the year of the
 * 日付, the book in the year of the 発生日).
 */
export function pieceDigest(tx: TxForYayoi & { voided: boolean }, piece: YayoiPiece, kindOf: (accountId: string) => AccountKind | undefined): string {
  if (tx.voided) return 'voided';
  if (piece === 'both' && tx.date !== tx.accrualDate) return 'split';
  const e = entryOf(tx, piece, null, kindOf);
  return e ? entryDigest(e) : `unfit:${tx.kind}`;
}

/** The journal in the old export's form (yayoi.ts: 27 項目, one row of 識別フラグ 2000), with the transaction's mark. */
export function exportJournalOf(e: YayoiEntry, account: (id: string) => AccountRow | null): ExportJournal {
  const line = (side: 'debit' | 'credit', id: string | null) => {
    const a = id ? account(id) : null;
    return { side, account: a?.name ?? '', sub: a?.sub ?? '', department: '', taxClass: taxOf(a), amountYen: e.amountYen, partner: '' };
  };
  const half = e.piece === 'accrual' ? 'accrual' : e.piece === 'payment' ? 'payment' : null;
  return { number: ledgerMarkNumber(e.number, half), date: e.date, memo: e.memo, sticky: 0, lines: [line('debit', e.debitId), line('credit', e.creditId)] };
}
