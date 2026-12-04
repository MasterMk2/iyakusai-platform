import type { LineRef } from '../../../shared/books-ledger.js';
import type { DepositRow, PaymentsStore } from '../../payments/store.js';
import type { BooksStore } from '../store.js';
import { lineKey } from './line-key.js';
import type { LedgerStore } from './store.js';
import type { SwitchStep } from './switch.js';
import { linkLine, type WriteOptions } from './write.js';

// 入金確認との対応の移し替え (P1-3, 2026-12-04): the old books keep, per deposit of the payments screen, the journal it
// was booked as or a mark that it is in the books some other way (deposit_links). At the switch they become ties of
// the statement line to the single-entry book (ledger_line_links), so that a deposit is not booked twice afterwards:
// a booked deposit is tied to the transaction its journal became (source 'payments', the deposit's id), a marked one
// is tied to nothing with its note. The line's key is the one the payments screen and the statements (C) both use.

/**
 * The n-th deposit of the same key: equal rows of a statement without a balance column are told apart by their order
 * (the payments import's own rule). Removed deposits are not counted, except the one asked about.
 */
export function depositOccurrence(payments: PaymentsStore, d: Pick<DepositRow, 'id' | 'dup_key'>): number {
  const rows = payments.db.prepare('SELECT id FROM deposits WHERE dup_key=? AND (removed_at IS NULL OR id=?) ORDER BY created_at, import_id, line, id').all(d.dup_key, d.id) as { id: string }[];
  return rows.findIndex((r) => r.id === d.id) + 1;
}

/** A deposit of the payments screen as a statement line of the single-entry book (C uses the same key). */
export function depositLineRef(payments: PaymentsStore, d: DepositRow): LineRef {
  return {
    kind: 'payments_deposit',
    id: d.id,
    accountId: null,
    date: d.booked_on,
    direction: 'in',
    amountYen: d.amount_yen,
    key: lineKey({ direction: 'in', date: d.booked_on, description: d.description, amountYen: d.amount_yen, balanceYen: d.balance_yen }, depositOccurrence(payments, d)),
  };
}

interface OldLink {
  depositId: string;
  journalId: string | null;
  note: string;
  journalSource: string | null;
  journalRef: string | null;
  journalVoided: number | null;
}

function oldLinks(books: BooksStore): OldLink[] {
  return (
    books.db
      .prepare(
        `SELECT d.deposit_id AS depositId, d.journal_id AS journalId, d.note AS note, j.source AS journalSource, j.source_ref AS journalRef, j.voided AS journalVoided
         FROM deposit_links d LEFT JOIN journals j ON j.id = d.journal_id ORDER BY d.at, d.deposit_id`,
      )
      .all() as unknown as OldLink[]
  ).map((r) => ({ ...r, journalVoided: r.journalVoided === null ? null : Number(r.journalVoided) }));
}

/** The money a booked deposit's journal put into an account (its money lines on the debit side). */
function journalMoneyIn(books: BooksStore, journalId: string): { moneyIn: number; lines: number } {
  const r = books.db
    .prepare(
      `SELECT count(*) AS lines, COALESCE(SUM(CASE WHEN l.side='debit' AND a.money=1 THEN l.amount_yen ELSE 0 END),0) - COALESCE(SUM(CASE WHEN l.side='credit' AND a.money=1 THEN l.amount_yen ELSE 0 END),0) AS moneyIn
       FROM lines l JOIN accounts a ON a.id = l.account_id WHERE l.journal_id=?`,
    )
    .get(journalId) as { lines: number; moneyIn: number };
  return { moneyIn: Number(r.moneyIn), lines: Number(r.lines) };
}

const MARK_NOTE = '切り替えの前に「別に記帳済み」の印';

/** What stops the move, in words (counts only). */
export function paymentsLinksBlockers(books: BooksStore, payments: PaymentsStore | null): string[] {
  const links = oldLinks(books);
  if (links.length === 0) return [];
  if (!payments) return [`入金確認のファイルが無いので、入金確認との対応 ${links.length} 件を移せません。`];
  const out: string[] = [];
  const missing = links.filter((l) => !payments.deposit(l.depositId)).length;
  if (missing > 0) out.push(`入金確認との対応のうち ${missing} 件は、入金確認に入金がありません。`);
  const booked = links.filter((l) => l.journalId !== null);
  const gone = booked.filter((l) => l.journalSource === null || l.journalVoided === 1).length;
  if (gone > 0) out.push(`入金から記帳した仕訳のうち ${gone} 件が、取り消されているか見つかりません。`);
  const foreign = booked.filter((l) => l.journalSource !== null && l.journalVoided !== 1 && (l.journalSource !== 'deposit' || l.journalRef !== l.depositId)).length;
  if (foreign > 0) out.push(`入金との対応のうち ${foreign} 件は、入金から記帳した仕訳ではない仕訳に結び付いています。`);
  let amount = 0;
  for (const l of booked) {
    const d = payments.deposit(l.depositId);
    if (!d || l.journalSource !== 'deposit' || l.journalVoided === 1) continue;
    const j = journalMoneyIn(books, l.journalId!);
    if (j.lines !== 2 || j.moneyIn !== d.amount_yen) amount += 1;
  }
  if (amount > 0) out.push(`入金から記帳した仕訳のうち ${amount} 件は、口座に入った額が入金の額と違うか、2 行の形ではありません。`);
  const keys = new Map<string, number>();
  for (const l of links) {
    const d = payments.deposit(l.depositId);
    if (!d) continue;
    const key = depositLineRef(payments, d).key;
    keys.set(key, (keys.get(key) ?? 0) + 1);
  }
  const twice = [...keys.values()].filter((n) => n > 1).length;
  if (twice > 0) out.push(`同じ銀行の行に見える入金が ${twice} 組、それぞれ別に記帳されています。`);
  return out;
}

/** Ties every old deposit link to the single-entry book (inside the switch's transaction). */
export function movePaymentsLinks(books: BooksStore, ledger: LedgerStore, payments: PaymentsStore, opts: WriteOptions): number {
  let moved = 0;
  for (const l of oldLinks(books)) {
    const d = payments.deposit(l.depositId)!;
    const line = depositLineRef(payments, d);
    if (l.journalId === null) {
      linkLine(ledger, line, [], l.note.trim() || MARK_NOTE, opts);
    } else {
      const txs = ledger.txs("voided=0 AND source='payments' AND (source_ref=? OR substr(source_ref,1,?)=?)", d.id, d.id.length + 1, `${d.id}#`);
      linkLine(ledger, line, txs.map((t) => t.id), '', opts);
    }
    moved += 1;
  }
  return moved;
}

/** The switch's step (BOOKS_SWITCH_STEPS): key 'payments-links'. */
export const paymentsLinksStep: SwitchStep = {
  key: 'payments-links',
  owner: 'P1',
  label: '入金確認との対応を明細との結び付けへ移す',
  blockers: paymentsLinksBlockers,
  run: ({ books, ledger, opts, payments }) => {
    if (oldLinks(books).length === 0) return;
    movePaymentsLinks(books, ledger, payments!, opts);
  },
};
