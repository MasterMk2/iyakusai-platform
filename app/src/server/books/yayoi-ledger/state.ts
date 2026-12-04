import type { Item, Tx } from '../../../shared/books-ledger.js';
import type { YayoiHalf, YayoiPiece } from '../../../shared/books-yayoi.js';
import { LedgerStore } from '../ledger/index.js';
import type { BooksStore } from '../store.js';
import { halvesInYayoi, type HalvesInYayoi } from './halves.js';
import { LEGACY_IN_YAYOI, LegacyJournals, type LegacyItemOrigin, type LegacyJournal } from './legacy.js';

// Which halves of every transaction 弥生 has (P1y, 2026-12-04): the old books' marks (legacy.ts), the item a
// transaction paid or received, and P1y's own record of what went to 弥生 after the switch (yayoi_ledger_halves).
// Reads only; the single-entry book through LedgerStore's reads.

export interface KeptHalf {
  txId: string;
  half: YayoiHalf;
  piece: YayoiPiece;
  /** exported: written to a file here; matched: an import found it in 弥生 already (基盤で記録済み, P1y-3). */
  how: 'exported' | 'matched';
  /** The export's id (exported), or the 弥生 journal's key (matched). */
  ref: string;
  digest: string;
  at: string;
  actorId: string;
}

/** P1y's record of the halves 弥生 has, by transaction. */
export function keptHalves(books: BooksStore): Map<string, KeptHalf[]> {
  const rows = books.db.prepare('SELECT tx_id, half, piece, how, ref, digest, at, actor_id FROM yayoi_ledger_halves ORDER BY at, tx_id, half').all() as Record<string, unknown>[];
  const out = new Map<string, KeptHalf[]>();
  for (const r of rows) {
    const h: KeptHalf = {
      txId: String(r.tx_id),
      half: String(r.half) as YayoiHalf,
      piece: String(r.piece) as YayoiPiece,
      how: String(r.how) as KeptHalf['how'],
      ref: String(r.ref),
      digest: String(r.digest),
      at: String(r.at),
      actorId: String(r.actor_id),
    };
    out.set(h.txId, [...(out.get(h.txId) ?? []), h]);
  }
  return out;
}

export interface TxYayoiState {
  tx: Tx;
  /** The item it paid or received, if any. */
  item: Item | null;
  /** Its own old journal (the switch's transactions), if any. */
  own: LegacyJournal | null;
  /** Where its item's 発生 was in the old books, if anywhere. */
  itemOrigin: LegacyItemOrigin | null;
  kept: KeptHalf[];
  has: HalvesInYayoi;
}

/** Every transaction (withdrawn ones too, in the order of the book) with the halves 弥生 has. */
export function yayoiStates(books: BooksStore, legacy: LegacyJournals = LegacyJournals.read(books)): TxYayoiState[] {
  const ledger = LedgerStore.of(books);
  const items = new Map(ledger.items({ includeVoided: true }).map((it) => [it.id, it]));
  const kept = keptHalves(books);
  return ledger.txs().map((tx) => {
    const item = tx.itemId ? (items.get(tx.itemId) ?? null) : null;
    const own = legacy.ofTx(tx);
    const itemOrigin = item ? legacy.ofItem(item) : null;
    const k = kept.get(tx.id) ?? [];
    const ownInYayoi = tx.source === 'yayoi' || (own !== null && LEGACY_IN_YAYOI.has(own.mark));
    const itemInYayoi = item ? item.owner === 'yayoi' || (itemOrigin !== null && LEGACY_IN_YAYOI.has(itemOrigin.mark)) : null;
    return { tx, item, own, itemOrigin, kept: k, has: halvesInYayoi(tx.kind, { ownInYayoi, itemInYayoi, kept: new Set(k.map((h) => h.half)) }) };
  });
}
