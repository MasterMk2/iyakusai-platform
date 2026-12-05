import type { ConversionPlan } from '../../../shared/books-conversion.js';
import { claimPaymentRef } from '../claims/store.js';
import { journalNumber, type BooksStore } from '../store.js';
import type { Tx } from '../../../shared/books-ledger.js';
import type { LedgerStore } from './store.js';

// The receipts at the switch (2026-12-05, 会計の UI; asked of P1 on 12/4 as 問い①). A receipt belongs to its journal
// (receipts.owner_kind 'journal'), and the switch made transactions without them: after it the photos, those attached
// from 証憑 too, were on no screen of the book. Now the switch moves each journal's live receipts to the transaction
// made from it, in the switch's own SQLite transaction (a refused or failed switch leaves them on the journal), and the
// way back on the day moves every transaction's receipts back to its journal before the transactions are removed.
// 証憑 reads its state from the receipt's owner, so an attached file follows by itself.
//
// Which transaction, when a journal makes several (one place, here):
// - a journal of the plan: the first of its transactions in the plan's order (`J-000123`, or `J-000123#1` when it was
//   split by 科目 or paid several items); for a journal booked from a deposit (source 'payments') the same, by its
//   record (the deposit's id, `#1`);
// - a journal that opens an item (a cost a member paid: 消耗品費／立替金, the bill of 未払金…): the transaction that pays
//   that item (its 科目・発生日・相手先 are the item's, so it is the cost in the single-entry book). Found on 12/5 in the
//   rehearsal on a copy of the books: 52 of the 60 receipts were on such journals. An item still open keeps them;
// - a 立替精算 journal (cl_…:accrual / cl_…:payment, moved by A-3's step): the claim's payment back, when it was paid
//   (the approval itself makes an item, not a transaction);
// - anything else (a journal taken back, the approval of a claim not yet paid back) keeps its receipts: they are listed
//   in the preview's notes with the journals' numbers.
// The way back: each receipt the switch moved goes back to the journal it came from (the switch keeps the list in the
// books' meta, MOVES_KEY: a settlement's transaction carries the settlement's number, not the item's journal); one sent
// to a transaction since (the entry form, 証憑) goes back by the transaction's record: migration `J-000123[#n]` → that
// journal; payments `<deposit id>[#n]` → the live journal booked from that deposit; claim `cl_…:payment` → that claim's
// live payment journal. Every transaction is the switch's at that point (a transaction written after it refuses the
// way back).

const CLAIM_JOURNAL_REF = /^(cl_[0-9a-f]{16}):(accrual|payment)$/;

/** The books' meta: the receipts the switch moved, [receipt id, journal id][] (removed by the way back). */
const MOVES_KEY = 'ledger.receiptMoves';

interface JournalReceipt {
  receiptId: string;
  journalId: string;
  seq: number;
  source: string;
  sourceRef: string | null;
  voided: number;
}

function liveJournalReceipts(books: BooksStore): JournalReceipt[] {
  return (
    books.db
      .prepare(
        `SELECT r.id AS receiptId, j.id AS journalId, j.seq AS seq, j.source AS source, j.source_ref AS sourceRef, j.voided AS voided
         FROM receipts r JOIN journals j ON j.id = r.owner_id
         WHERE r.owner_kind = 'journal' AND r.removed_at IS NULL ORDER BY j.seq, r.uploaded_at, r.id`,
      )
      .all() as unknown as JournalReceipt[]
  ).map((r) => ({ ...r, seq: Number(r.seq), voided: Number(r.voided) }));
}

/**
 * Where a journal's receipts go: the plan's transaction (source and record), or a claim's payment back (`claim`: the
 * claim's id; there only when A-3's step paid it back); null: they stay.
 */
type Target = { source: 'migration' | 'payments' | 'claim'; sourceRef: string; claim?: string } | null;

function targetsOf(plan: ConversionPlan) {
  const first = new Map<string, { source: 'migration' | 'payments'; sourceRef: string }>();
  for (const t of plan.txs) if (!first.has(t.journalRef)) first.set(t.journalRef, { source: t.source, sourceRef: t.sourceRef });
  // The item a journal opened (its ref is the journal's number) and the first transaction that pays it.
  const payer = new Map<string, { source: 'migration' | 'payments'; sourceRef: string }>();
  for (const t of plan.txs) if (t.itemRef && !payer.has(t.itemRef)) payer.set(t.itemRef, { source: t.source, sourceRef: t.sourceRef });
  return (r: JournalReceipt): Target => {
    if (r.voided) return null;
    const ref = journalNumber(r.seq);
    const inPlan = first.get(ref) ?? payer.get(ref);
    if (inPlan) return inPlan;
    const m = r.source === 'claim' ? CLAIM_JOURNAL_REF.exec(r.sourceRef ?? '') : null;
    return m ? { source: 'claim', sourceRef: claimPaymentRef(m[1]!), claim: m[1]! } : null;
  };
}

/** The journals' numbers, shown a few and then counted. */
const listed = (refs: string[]) => {
  const unique = [...new Set(refs)];
  return `${unique.slice(0, 10).join('・')}${unique.length > 10 ? ` ほか ${unique.length - 10} 件` : ''}`;
};

/**
 * The preview's note (read only): how many receipts the switch will move, and which journals keep theirs. `paidClaims`
 * is A-3's plan's claims with a payment back. Null when no journal has a receipt.
 */
export function receiptsMoveNote(books: BooksStore, plan: ConversionPlan, paidClaims: ReadonlySet<string>): string | null {
  const rows = liveJournalReceipts(books);
  if (rows.length === 0) return null;
  const target = targetsOf(plan);
  const moves = (r: JournalReceipt) => {
    const t = target(r);
    return t !== null && (!t.claim || paidClaims.has(t.claim));
  };
  const moving = rows.filter(moves);
  const staying = rows.filter((r) => !moves(r));
  const journals = new Set(moving.map((r) => r.journalId)).size;
  let note = `領収書 ${moving.length} 枚（仕訳 ${journals} 件）を、その仕訳からできる取引へ移します。`;
  if (staying.length > 0) note += `移す先の取引が無い領収書 ${staying.length} 枚は古い仕訳に残り、切り替えのあとの帳簿には出ません（${listed(staying.map((r) => journalNumber(r.seq)))}。取り消した仕訳、まだ払っていない項目の仕訳、返金前の立替精算の仕訳）。`;
  return note;
}

/**
 * Inside the switch, after the conversion and the steps are written: each journal's live receipts to its transaction.
 * Returns what moved and the journals that kept theirs, or the problems (a journal of the plan whose transaction is
 * missing, or a receipt still on such a journal), for the switch to refuse with the rest.
 */
export function moveJournalReceipts(books: BooksStore, ledger: LedgerStore, plan: ConversionPlan, at: { actor: string; now: string }): { moved: number; kept: string[]; problems: string[] } {
  const target = targetsOf(plan);
  const problems: string[] = [];
  const kept: string[] = [];
  let moved = 0;
  const move = books.db.prepare("UPDATE receipts SET owner_kind='tx', owner_id=? WHERE id=? AND owner_kind='journal'");
  const moves: [string, string][] = [];
  for (const r of liveJournalReceipts(books)) {
    const t = target(r);
    const ref = journalNumber(r.seq);
    if (!t) {
      kept.push(ref);
      continue;
    }
    const tx: Tx | null = ledger.txBySource(t.source, t.sourceRef);
    if (!tx && t.claim) {
      // A claim not paid back (or one A-3's step did not move): its approval made an item, not a transaction.
      kept.push(ref);
      continue;
    }
    if (!tx) {
      problems.push(`${ref} の領収書を移す取引（${t.sourceRef}）がありません。`);
      continue;
    }
    move.run(tx.id, r.receiptId);
    moves.push([r.receiptId, r.journalId]);
    books.addHistory('tx', tx.id, at.actor, at.now, 'receipt_moved', { from: ref });
    moved += 1;
  }
  books.setMeta(MOVES_KEY, moves.length > 0 ? JSON.stringify(moves) : null);
  // The check: no live receipt is left on a journal that has a transaction to take it.
  for (const r of liveJournalReceipts(books)) {
    const t = target(r);
    if (t && ledger.txBySource(t.source, t.sourceRef)) problems.push(`${journalNumber(r.seq)} に領収書が残っています。`);
  }
  return { moved, kept: [...new Set(kept)], problems };
}

/** The journal a transaction of the switch came from (the way back), or null. */
function journalOfTx(books: BooksStore, tx: Tx): string | null {
  const ref = tx.sourceRef ?? '';
  const base = ref.replace(/#\d+$/, '');
  if (tx.source === 'migration') {
    const m = /^J-(\d+)$/.exec(base);
    if (!m) return null;
    const row = books.db.prepare('SELECT id FROM journals WHERE seq=?').get(Number(m[1])) as { id: string } | undefined;
    return row?.id ?? null;
  }
  if (tx.source === 'payments' || tx.source === 'claim') {
    const source = tx.source === 'payments' ? 'deposit' : 'claim';
    const row = books.db.prepare('SELECT id FROM journals WHERE source=? AND source_ref=? AND voided=0 ORDER BY seq DESC').get(source, base) as { id: string } | undefined;
    return row?.id ?? null;
  }
  return null;
}

/** The switch's list of moves (receipt → its journal); empty when there is none or it cannot be read. */
function recordedMoves(books: BooksStore): Map<string, string> {
  try {
    const list = JSON.parse(books.meta(MOVES_KEY) ?? '[]') as unknown;
    return new Map(Array.isArray(list) ? list.filter((x): x is [string, string] => Array.isArray(x) && typeof x[0] === 'string' && typeof x[1] === 'string') : []);
  } catch {
    return new Map();
  }
}

/** The receipts (live or taken off) on the transactions, with the journal each goes back to (null: none found). */
function txReceipts(books: BooksStore, ledger: LedgerStore): { receiptId: string; tx: Tx; journalId: string | null }[] {
  const moved = recordedMoves(books);
  const rows = books.db.prepare("SELECT id, owner_id FROM receipts WHERE owner_kind='tx' ORDER BY id").all() as { id: string; owner_id: string }[];
  return rows.flatMap((r) => {
    const tx = ledger.tx(r.owner_id);
    return tx ? [{ receiptId: r.id, tx, journalId: moved.get(r.id) ?? journalOfTx(books, tx) }] : [];
  });
}

/** What stops the way back here: a transaction's receipt with no journal to go back to (in words). */
export function receiptsRevertBlockers(books: BooksStore, ledger: LedgerStore): string[] {
  const lost = txReceipts(books, ledger).filter((r) => r.journalId === null);
  if (lost.length === 0) return [];
  return [`取引の領収書 ${lost.length} 枚に、戻す先の仕訳がありません（${listed(lost.map((r) => r.tx.number))}）。取引の「領収書」で外してから戻してください。`];
}

/** The way back on the day, before the transactions are removed: every transaction's receipts back to their journals. */
export function moveReceiptsBack(books: BooksStore, ledger: LedgerStore): number {
  const back = books.db.prepare("UPDATE receipts SET owner_kind='journal', owner_id=? WHERE id=? AND owner_kind='tx'");
  let n = 0;
  for (const r of txReceipts(books, ledger)) {
    if (!r.journalId) continue;
    back.run(r.journalId, r.receiptId);
    n += 1;
  }
  books.setMeta(MOVES_KEY, null);
  return n;
}
