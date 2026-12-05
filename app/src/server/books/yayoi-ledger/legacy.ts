import type { Item, Tx } from '../../../shared/books-ledger.js';
import { journalNumber, type BooksStore } from '../store.js';

// What the old books (版 '1') knew about 弥生, read for the rows of the single-entry book that the switch wrote (P1y,
// 2026-12-04). The switch does not copy these marks (its steps write the ledger_ tables only, and the way back on the
// day empties those); the old journals stay after the switch, read only, and each converted row carries its journal's
// number, so the mark is read from there whenever it is needed. Reads only (the old tables are not written in 版 '2').
// - A row the switch wrote has the switch's time (meta ledger.switchedAt); a later row is the book's own and has no
//   old journal, whatever its record says.
// - From a transaction: 出どころ migration → its sourceRef J-000123 (or J-000123#2); payments (入金から記帳) → the
//   deposit's id (#n when split) on the live journal of source 'deposit'; claim (moved by 立替精算 at the switch, A-3)
//   → cl_…:payment on the live journal of source 'claim'.
// - From an item: owner migration → its ownerRef J-000123, or opening:<account> (an opening balance, which came from
//   弥生); claim → cl_…:accrual. A record that matches none of these (the demo's) has no old journal.

export type LegacyMark = 'from_yayoi' | 'exported' | 'exported_dirty' | 'unexported' | 'opening';

/** The marks of what 弥生 has already: from 弥生, sent (also when changed since: 弥生 has it, to be fixed by hand). */
export const LEGACY_IN_YAYOI: ReadonlySet<LegacyMark> = new Set<LegacyMark>(['from_yayoi', 'exported', 'exported_dirty', 'opening']);

export interface LegacyJournal {
  id: string;
  /** J-000123. */
  number: string;
  date: string;
  source: string;
  sourceRef: string | null;
  voided: boolean;
  /** The old export it went in (yayoi_exports), or null. */
  batch: string | null;
  /** Sent and changed since (弥生で手で直す of the old books). */
  dirty: boolean;
  version: number;
  mark: LegacyMark;
}

export interface LegacyItemOrigin {
  mark: LegacyMark;
  /** The old journal of its 発生 (null for an opening balance). */
  journal: LegacyJournal | null;
  /** The list account it sat on in the old books (立替金・未払金・未収入金…), when known. */
  listAccountId: string | null;
}

/** The old books' mark of a journal. */
export function legacyMarkOf(j: { source: string; batch: string | null; dirty: boolean }): LegacyMark {
  if (j.source === 'yayoi') return 'from_yayoi';
  if (j.batch !== null) return j.dirty ? 'exported_dirty' : 'exported';
  return 'unexported';
}

const JOURNAL_REF = /^J-(\d{6})(?:#\d+)?$/;
const liveKey = (source: string, ref: string) => `${source}\u0000${ref}`;

/** The old journals, read once for a list (an export's plan reads every transaction). */
export class LegacyJournals {
  private readonly listAccounts = new Map<string, string | null>();

  private constructor(
    private readonly books: BooksStore,
    /** The switch's time; null before the switch (nothing is from the old books then). */
    readonly switchedAt: string | null,
    private readonly bySeq: Map<number, LegacyJournal>,
    private readonly live: Map<string, LegacyJournal>,
  ) {}

  static read(books: BooksStore): LegacyJournals {
    const rows = books.db.prepare('SELECT id, seq, date, source, source_ref, voided, yayoi_batch, yayoi_dirty, version FROM journals ORDER BY seq').all() as {
      id: string;
      seq: number;
      date: string;
      source: string;
      source_ref: string | null;
      voided: number;
      yayoi_batch: string | null;
      yayoi_dirty: number;
      version: number;
    }[];
    const bySeq = new Map<number, LegacyJournal>();
    const live = new Map<string, LegacyJournal>();
    for (const r of rows) {
      const j: LegacyJournal = {
        id: String(r.id),
        number: journalNumber(Number(r.seq)),
        date: String(r.date),
        source: String(r.source),
        sourceRef: r.source_ref === null ? null : String(r.source_ref),
        voided: Number(r.voided) === 1,
        batch: r.yayoi_batch === null ? null : String(r.yayoi_batch),
        dirty: Number(r.yayoi_dirty) === 1,
        version: Number(r.version),
        mark: 'unexported',
      };
      j.mark = legacyMarkOf(j);
      bySeq.set(Number(r.seq), j);
      if (!j.voided && j.sourceRef) live.set(liveKey(j.source, j.sourceRef), j);
    }
    return new LegacyJournals(books, books.meta('ledger.switchedAt'), bySeq, live);
  }

  /** Written by the switch (at its time); a row written later is the book's own. */
  private bySwitch(createdAt: string): boolean {
    return this.switchedAt !== null && createdAt <= this.switchedAt;
  }

  /** A journal by its number (J-000123), or null. */
  journal(number: string): LegacyJournal | null {
    const m = JOURNAL_REF.exec(number);
    return m ? (this.bySeq.get(Number(m[1])) ?? null) : null;
  }

  /** The old journal a transaction was converted from (the switch's rows only), or null. */
  ofTx(tx: Pick<Tx, 'source' | 'sourceRef' | 'createdAt'>): LegacyJournal | null {
    const ref = tx.sourceRef;
    if (!ref) return null;
    let found: LegacyJournal | null;
    if (tx.source === 'migration') found = this.journal(ref);
    else if (tx.source === 'payments') found = this.live.get(liveKey('deposit', ref.replace(/#\d+$/, ''))) ?? null;
    else if (tx.source === 'claim') found = this.live.get(liveKey('claim', ref)) ?? null;
    else return null;
    return found && this.bySwitch(tx.createdAt) ? found : null;
  }

  /** Where an item's 発生 was in the old books (the switch's items only), or null. */
  ofItem(item: Pick<Item, 'owner' | 'ownerRef' | 'createdAt'>): LegacyItemOrigin | null {
    let found: LegacyJournal | null;
    if (item.owner === 'migration') {
      if (item.ownerRef.startsWith('opening:')) {
        return this.bySwitch(item.createdAt) ? { mark: 'opening', journal: null, listAccountId: item.ownerRef.slice('opening:'.length).split('#')[0]! } : null;
      }
      found = /^J-\d{6}$/.test(item.ownerRef) ? this.journal(item.ownerRef) : null;
    } else if (item.owner === 'claim') {
      found = this.live.get(liveKey('claim', `${item.ownerRef}:accrual`)) ?? null;
    } else {
      return null;
    }
    if (!found || !this.bySwitch(item.createdAt)) return null;
    return { mark: found.mark, journal: found, listAccountId: this.listAccountOf(found) };
  }

  /** The old journal's list account: its line that is neither a money account nor income/expense (立替金…). */
  listAccountOf(j: LegacyJournal): string | null {
    if (this.listAccounts.has(j.id)) return this.listAccounts.get(j.id)!;
    const row = this.books.db
      .prepare("SELECT l.account_id AS id FROM lines l JOIN accounts a ON a.id=l.account_id WHERE l.journal_id=? AND a.money=0 AND a.kind NOT IN ('income','expense') ORDER BY l.line_no LIMIT 1")
      .get(j.id) as { id: string } | undefined;
    const id = row ? String(row.id) : null;
    this.listAccounts.set(j.id, id);
    return id;
  }

  /** Journals sent in the old books and changed (or withdrawn) since: still to be fixed in 弥生 by hand. */
  dirtyJournals(): LegacyJournal[] {
    return [...this.bySeq.values()].filter((j) => j.batch !== null && j.dirty);
  }
}
