import { yen } from '../../../../shared/books';
import type { TxView } from '../../../../shared/books-ledger-tx';

// How a transaction of the single-entry book reads on the screens (版 '2', 担当 P1-4): its amount with the way the
// money went, and its accounts and 科目 (a 移動 from → to, a 付け替え from → to). No 借方・貸方.

/** ＋ money in, − money out; a 移動 and a 付け替え move it without a sign. */
export function txAmount(t: Pick<TxView, 'kind' | 'amountYen'>): string {
  if (t.kind === 'income') return `＋${yen(t.amountYen)}`;
  if (t.kind === 'expense') return `−${yen(t.amountYen)}`;
  return yen(t.amountYen);
}

/** The money accounts: the one of a 収入・支出, a 移動's from → to; none for a 付け替え. */
export function accountsLine(t: Pick<TxView, 'kind' | 'accountTitle' | 'toAccountTitle'>): string | null {
  if (t.kind === 'move') return `${t.accountTitle ?? ''} → ${t.toAccountTitle ?? ''}`;
  return t.accountTitle;
}

/** The 科目: the one of a 収入・支出, a 付け替え's from → to; none for a 移動. */
export function categoriesLine(t: Pick<TxView, 'kind' | 'categoryTitle' | 'toCategoryTitle'>): string | null {
  if (t.kind === 'reclass') return `${t.categoryTitle ?? ''} → ${t.toCategoryTitle ?? ''}`;
  return t.categoryTitle;
}

/** A row's reading of where the money went: 口座 ← 科目 (収入), 口座 → 科目 (支出), 元 → 先. */
export function flowLine(t: Pick<TxView, 'kind' | 'accountTitle' | 'toAccountTitle' | 'categoryTitle' | 'toCategoryTitle'>): string {
  if (t.kind === 'income') return `${t.accountTitle ?? ''} ← ${t.categoryTitle ?? ''}`;
  if (t.kind === 'expense') return `${t.accountTitle ?? ''} → ${t.categoryTitle ?? ''}`;
  if (t.kind === 'move') return `${t.accountTitle ?? ''} → ${t.toAccountTitle ?? ''}`;
  return `${t.categoryTitle ?? ''} → ${t.toCategoryTitle ?? ''}`;
}
